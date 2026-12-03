'use strict';

const byId = id => document.getElementById(id);
const letters = ['A', 'B', 'C', 'D'];
const modes = {identity: '원본 Top2', A512: 'A512', B25: 'B25'};
const options = new Map();
let serverReady = false;
let archive = null;
let running = false;
let jobId = null;
let awaitingRoute = false;
let controlPending = false;
let boardConfigured = false;
let view = 'saved';
let captures = [];
let captureError = '';
let liveState = null;
let inspection = null;
let catalogMessage = 'GPU 서버 확인 중';

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

async function api(path, body) {
  const response = await fetch(path, body ? {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body), cache: 'no-store'
  } : {cache: 'no-store'});
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || '요청을 처리할 수 없습니다.');
  return value;
}

function showError(message) {
  byId('error').textContent = message;
  byId('error').hidden = false;
}

for (const label of letters) {
  const row = document.createElement('div');
  row.className = 'choice';
  const input = document.createElement('textarea');
  input.id = 'choice' + label;
  input.rows = 1;
  input.required = true;
  const name = element('label', label);
  name.htmlFor = input.id;
  row.append(name, input);
  byId('choices').append(row);
}

function question() {
  return {
    question: byId('stem').value.trim(),
    choices: letters.map(label => byId('choice' + label).value.trim()),
    gold: byId('gold').value || null
  };
}

function loadQuestion() {
  const preset = options.get(byId('preset').value);
  byId('stem').value = preset?.question || '';
  letters.forEach((letter, i) => { byId('choice' + letter).value = preset?.choices[i] || ''; });
  byId('gold').value = preset?.gold || '';
  clearResult();
}

function drawPipeline(state) {
  const list = byId('pipeline');
  list.hidden = !state;
  list.replaceChildren();
  if (!state) return;
  const has = type => state.events.some(event => event.type === type);
  const names = ['GPU 앞단 · 원본 답과 라우터 입력', state.rehearsal ? '소프트웨어 기준 배정' : 'FPGA · Expert 배정', 'GPU 후단 · 배정을 반영한 답'];
  const completed = [has('prepared'), has('board_complete'), state.status === 'complete'];
  const active = [has('started'), completed[0] && state.status !== 'awaiting_route', completed[1]];
  const halted = ['error','cancelled','cancelling'].includes(state.status);
  names.forEach((name, i) => {
    let status = '대기';
    if (completed[i]) status = '완료';
    else if (active[i]) status = halted ? '중단' : '진행 중';
    list.append(element('li', name + ' · ' + status));
  });
}

function clearResult() {
  if (running || view !== 'live') return;
  liveState = null;
  drawPipeline(null);
  drawBoard(null);
  byId('captureInputs').replaceChildren();
  byId('baselineSource').textContent = '이번 요청의 원본 Top2 배정';
  showArchive();
  byId('phase').textContent = serverReady ? 'GPU 연결 완료 · 실행 대기' : 'GPU 연결 대기';
  byId('detail').textContent = serverReady ? '입력 준비를 누르면 원본 답과 라우터 입력을 계산합니다.' : catalogMessage + ' · 연결 전에도 문항을 편집할 수 있습니다.';
  byId('error').hidden = true;
  byId('measurements').replaceChildren();
  byId('trace').textContent = '실행 기록을 기다립니다.';
  paintAnswers(null, null, question(), null);
}

function showArchive() {
  const container = byId('archived');
  const input = question();
  const saved = archive?.cases.find(c => c.id === byId('preset').value && c.question === input.question
    && c.choices.length === input.choices.length && c.choices.every((v,i) => v === input.choices[i]));
  const mode = byId('mode').value;
  byId('archiveRows').replaceChildren();
  container.hidden = !saved?.modes.identity || !saved.modes[mode];
  if (container.hidden) { container.open = false; return; }
  byId('archiveOrigin').textContent = '저장 실행 ' + archive.origin.run_id + ' · ' + saved.id;
  for (const key of new Set(['identity', mode])) {
    const result = saved.modes[key];
    const row = document.createElement('tr');
    const prediction = result.label + (result.top_score_tied ? ' (동점)' : '');
    row.append(element('th', modes[key]), element('td', prediction),
      ...result.logits.map(score => element('td', String(score))));
    byId('archiveRows').append(row);
  }
}

function paintAnswer(prefix, prediction, input) {
  const index = letters.indexOf(prediction?.label);
  byId(prefix + 'Label').textContent = index >= 0 ? letters[index] : '—';
  byId(prefix + 'Text').textContent = index >= 0 ? input.choices[index] : '';
  byId(prefix + 'Mark').textContent = index >= 0 && input.gold
    ? (letters[index] === input.gold ? '정답' : '오답 (정답 ' + input.gold + ')') : '';
}

function showTie(score) {
  if (!score) return '대기';
  if (score.top_score_tied === false) return '없음';
  if (score.top_score_tied !== true) return '정보 없음';
  const ties = score.tied_labels || letters.filter((_, i) =>
    score.logits?.length === 4 && score.logits[i] === Math.max(...score.logits));
  return ties.join(', ') || '있음';
}

function paintAnswers(native, routed, input, origin) {
  const key = letters.indexOf(input.gold);
  byId('knownAnswer').hidden = key < 0;
  byId('knownAnswer').textContent = key < 0 ? '' : '기준 정답 ' + input.gold + ' · ' + input.choices[key];
  paintAnswer('baseline', native, input);
  paintAnswer('answer', routed, input);
  byId('source').textContent = {
    physical_board: '실제 FPGA 반환 배정', software_reference: '이번 요청의 SW 기준 배정'
  }[origin] || '응답 대기';
  byId('scores').replaceChildren();
  letters.forEach((letter, index) => {
    const row = document.createElement('tr');
    row.append(element('th', letter));
    for (const prediction of [native, routed]) {
      const score = prediction?.logits?.[index];
      row.append(element('td', Number.isFinite(score) ? String(score) : '—'));
    }
    byId('scores').append(row);
  });
  byId('ties').textContent = native || routed
    ? '최고점 동점  |  원본 ' + showTie(native) + '  /  라우터 경유 ' + showTie(routed) : '';
}

function measurements(prepared, state) {
  const result = state.result;
  const hardware = result?.hardware || state.events.find(e => e.type === 'board_complete')?.hardware;
  const origin = hardware?.origin || result?.origin;
  const ref = hardware?.reference_check;
  const rows = [
    ['요청 ID', result?.run_id || prepared?.run_id || state.events.find(e => e.type === 'started')?.run_id],
    ['라우터 모드', modes[state.mode] || state.mode],
    ['예시와 질문 및 보기 토큰 수', Number.isFinite(prepared?.prompt_tokens) ? prepared.prompt_tokens + '토큰' : null],
    ['토큰 ID SHA-256', prepared?.input_ids_sha256],
    ['요청 SHA-256', result?.request_sha256 || prepared?.request_sha256],
    [origin === 'physical_board' ? '보드 반환 SHA-256' : 'SW 기준 출력 SHA-256', hardware?.payload_sha256],
    ['GPU가 소비한 출력 SHA-256', result?.payload_sha256],
    ['출력 SHA-256 대조', hardware?.payload_sha256 && result?.payload_sha256 ?
      (hardware.payload_sha256 === result.payload_sha256 ? '일치' : '불일치') : null]
  ];
  if (hardware) {
    const physical = origin === 'physical_board';
    const status = {match:'일치', mismatch:'불일치', pending:'판정 보류', rehearsal:'GPU 예행'}[ref?.status];
    rows.push(['같은 모드의 SW 512행 기준과 대조', status || (physical ? '판정 보류' : 'GPU 예행')]);
    if (physical && ['match','mismatch'].includes(ref?.status)) {
      rows.push(['ID 불일치 행', ref.id_mismatch_rows], ['Gate 비트 불일치 행', ref.gate_mismatch_rows]);
    }
    if (physical) rows.push(['PL 전체 사이클', hardware.counters?.total ?? '미수신']);
  }
  for (const [key, label] of [['host_board_roundtrip','맥 → 보드 → 맥 왕복'], ['gpu_tail_roundtrip','GPU 후단 요청 왕복']]) {
    const value = result?.elapsed_seconds?.[key];
    if (Number.isFinite(value)) rows.push([label, (value * 1000).toFixed(3) + ' ms']);
  }
  if (Number.isFinite(result?.gpu_tail_ms)) rows.push(['GPU 후단 계산', result.gpu_tail_ms.toFixed(3) + ' ms']);
  if (Number.isFinite(result?.elapsed_seconds?.active_total)) {
    rows.push(['사람의 준비 대기를 제외한 왕복 시간', result.elapsed_seconds.active_total.toFixed(3) + ' s']);
  }
  if (Number.isFinite(result?.elapsed_seconds?.user_wait)) {
    rows.push(['준비 후 실행 버튼 대기', result.elapsed_seconds.user_wait.toFixed(3) + ' s']);
  }
  if (Number.isFinite(result?.elapsed_seconds?.total)) {
    rows.push(['맥 요청부터 최종 응답까지', result.elapsed_seconds.total.toFixed(3) + ' s']);
  }
  byId('measurements').replaceChildren();
  for (const [name,value] of rows) if (value != null) {
    byId('measurements').append(element('dt',name), element('dd',String(value)));
  }
}

function render(state, input) {
  drawPipeline(state);
  const prepared = state.events.find(e => e.type === 'prepared');
  const reply = state.events.find(e => e.type === 'board_complete');
  const origin = state.result?.hardware?.origin || state.result?.origin || reply?.hardware?.origin;
  paintAnswers(state.result?.baseline || prepared?.baseline, state.result?.answer, input, origin);
  measurements(prepared, state);
  showInputs(prepared);
  const board = state.result?.hardware?.inspector || reply?.board;
  if (board !== inspection) drawBoard(board || null);
  byId('baselineSource').textContent = '이번 요청의 원본 Top2 배정';
  byId('trace').textContent = JSON.stringify({events:state.events, result:state.result, error:state.error}, null, 2);
  let title = '요청 접수', detail = 'GPU worker가 이 요청을 시작할 때까지 기다립니다.';
  if (state.events.some(e => e.type === 'started')) {
    title = 'GPU 앞단 실행 중';
    detail = '서버가 질문과 보기 전체를 토큰화하고 Layer 31 입력을 계산합니다.';
  }
  if (prepared) {
    title = 'Layer 31 입력 수신 완료';
    detail = 'Activation 4 MiB와 가중치 64 KiB를 확인했습니다. ' +
      (state.rehearsal ? '이번 입력의 소프트웨어 기준 배정을 준비합니다.' : '실제 보드의 4 KiB 반환값을 기다립니다.');
  }
  if (prepared && state.auto_continue && !reply) {
    title = state.rehearsal ? '소프트웨어 기준 배정 적용 중' : '실보드 출력 대기';
  }
  if (state.status === 'awaiting_route') {
    title = '입력 준비 완료 · 실행 대기';
    const act = prepared?.activation?.bytes;
    const weight = prepared?.weight?.bytes;
    const size = Number.isFinite(act) && Number.isFinite(weight)
      ? 'Activation ' + (act / 1048576) + ' MiB, 가중치 ' + (weight / 1024) + ' KiB 확인. ' : '';
    detail = size + (state.rehearsal ? '같은 요청으로 GPU 후단 예행을 시작할 수 있습니다.' : '같은 요청의 입력을 보드로 보낼 수 있습니다.');
    if (state.expires_at) detail += ' 대기 종료 ' + new Date(state.expires_at * 1000).toLocaleTimeString('ko-KR');
  }
  if (reply) {
    title = '라우터 출력 확인 · GPU 후단 실행 중';
    detail = (origin === 'physical_board' ? '실보드에서 받은 ' : '소프트웨어 기준 ') +
      '4 KiB를 사용해 GPU가 최종 선택지 점수를 계산합니다.';
  }
  if (state.status === 'complete') {
    title = origin === 'physical_board' ? '실보드 경유 실행 완료' : 'GPU 예행 완료';
    detail = '이 요청에서 계산한 원본 답과 라우터 경유 답입니다.';
  } else if (state.status === 'cancelled' || state.status === 'cancelling') {
    title = state.status === 'cancelled' ? '요청 취소됨' : '요청 취소 중';
    detail = state.error || 'GPU 대기 상태를 해제합니다.';
  } else if (state.status === 'error') {
    title = '실행 중단'; detail = '';
    showError(state.error);
  }
  awaitingRoute = state.status === 'awaiting_route';
  byId('continue').textContent = state.rehearsal ? 'GPU 후단 예행 시작' : '보드 실행';
  byId('continue').hidden = !awaitingRoute;
  byId('cancel').hidden = !awaitingRoute;
  byId('phase').textContent = title;
  byId('detail').textContent = detail;
}

function lock(value) {
  running = value;
  byId('controls').disabled = value;
  byId('savedTab').disabled = value;
  byId('run').disabled = value || !serverReady || (byId('route').value === 'board' && !boardConfigured);
  byId('exampleHint').textContent = value ? '선택한 문항을 실행하고 있습니다.' : byId('run').disabled
    ? '예시를 눌러 질문과 기준 정답을 확인하세요. 연결 후 실행할 수 있습니다.'
    : '예시를 누르면 선택한 경로와 모드로 끝까지 실행합니다.';
  byId('run').textContent = value ? '현재 요청 진행 중' : '입력 준비';
}

function routeHelp() {
  byId('routeHelp').textContent = byId('route').value === 'board'
    ? (boardConfigured ? '맥이 보드에 입력을 보내고 실제 반환값을 기다립니다.' : '실보드 경로를 선택했습니다. 실행하려면 GPU와 보드 명령 설정이 필요합니다.')
    : boardConfigured ? '이번 입력에서 만든 SW 기준 4 KiB로 GPU 후단을 실행합니다.'
      : '보드 명령이 설정되지 않았습니다. SW 기준 4 KiB로 GPU 후단을 실행할 수 있습니다.';
}

async function poll(id, input) {
  try {
    const state = await api('/api/runs/' + encodeURIComponent(id));
    liveState = {state, input};
    if (view === 'live') render(state, input);
    if (['running','awaiting_route','cancelling'].includes(state.status)) {
      setTimeout(() => poll(id, input), 500);
    } else {
      jobId = null;
      lock(false);
      const catalog = await api('/api/catalog');
      if (catalog.status !== 'ready') connectionStatus(catalog);
    }
  } catch (error) {
    showError(error.message);
    byId('phase').textContent = '로컬 실행 상태 연결 끊김';
    byId('detail').textContent = 'GPU 요청이 아직 실행 중일 수 있습니다. 맥의 실행 터미널을 확인해 주세요.';
  }
}

async function routeAction(action) {
  if (!jobId || !awaitingRoute || controlPending) return;
  controlPending = true;
  byId('continue').disabled = byId('cancel').disabled = true;
  try {
    await api('/api/runs/' + jobId + '/' + action, {});
    awaitingRoute = false;
    byId('continue').hidden = byId('cancel').hidden = true;
  } catch (error) {
    showError(error.message);
  } finally {
    controlPending = false;
    byId('continue').disabled = byId('cancel').disabled = false;
  }
}
byId('continue').addEventListener('click', () => routeAction('continue'));
byId('cancel').addEventListener('click', () => routeAction('cancel'));
window.addEventListener('pagehide', () => {
  if (jobId && running) {
    fetch('/api/runs/' + jobId + '/cancel', {method:'POST', headers:{'Content-Type':'application/json'}, body:'{}', keepalive:true}).catch(() => {});
  }
});

byId('preset').addEventListener('change', loadQuestion);
byId('form').addEventListener('input', clearResult);
byId('route').addEventListener('change', () => { routeHelp(); lock(running); });
byId('form').addEventListener('submit', event => {
  event.preventDefault();
  submitQuestion(false);
});

async function submitQuestion(autoContinue) {
  if (view !== 'live' || !serverReady || running || byId('run').disabled) return;
  const input = question();
  const preset = options.get(byId('preset').value);
  const unchanged = preset?.regression && preset.question === input.question &&
    preset.choices.every((c,i) => c === input.choices[i]);
  const body = {case_id: unchanged ? preset.id : 'custom', mode:byId('mode').value,
    rehearsal:byId('route').value === 'rehearsal', grading_gold:input.gold};
  if (autoContinue) body.auto_continue = true;
  if (!unchanged) body.question = input;
  clearResult();
  lock(true);
  byId('phase').textContent = '서버에 요청 중';
  try {
    const job = await api('/api/runs', body);
    jobId = job.id;
    await poll(job.id, input);
  } catch (error) {
    showError(error.message);
    byId('phase').textContent = '요청 실패';
    lock(false);
  }
}

function connectionStatus(catalog) {
  const connecting = catalog.status === 'connecting';
  serverReady = false;
  routeHelp();
  lock(false);
  byId('connection').textContent = connecting ? 'GPU 연결 및 모델 준비 중' : 'GPU 연결 필요';
  byId('retry').hidden = connecting;
  catalogMessage = catalog.error || (connecting ? '모델 준비 중' : 'GPU 서버 연결 필요');
  if (view === 'live' && !liveState) clearResult();
}

async function connect(retry = false) {
  try {
    const catalog = await api(retry ? '/api/connect' : '/api/catalog', retry ? {} : undefined);
    const previousPreset = byId('preset').value;
    const previousMode = byId('mode').value;
    const previousRoute = byId('route').value;
    archive = catalog.archive;
    boardConfigured = catalog.board_configured === true;
    const presetSelect = byId('preset');
    const previousItem = options.get(previousPreset);
    options.clear();
    presetSelect.replaceChildren(new Option('새 문항 직접 입력', ''));
    const cards = byId('exampleList');
    cards.replaceChildren();
    for (const [name, items, regression] of [
      ['기준 문항', catalog.cases, true], ['창작 예시', catalog.examples, false]
    ]) {
      const group = document.createElement('optgroup');
      group.label = name;
      for (const item of items || []) {
        options.set(item.id, {...item, regression});
        const title = item.title || item.id;
        group.append(new Option(title, item.id));
        const button = element('button', title);
        button.type = 'button';
        button.title = item.question;
        button.addEventListener('click', () => {
          presetSelect.value = item.id;
          loadQuestion();
          if (!byId('run').disabled) submitQuestion(true);
        });
        cards.append(button);
      }
      presetSelect.append(group);
    }
    if (previousItem && !options.has(previousPreset) && catalog.status !== 'ready') {
      options.set(previousPreset, previousItem);
      presetSelect.append(new Option(previousPreset, previousPreset));
    }
    presetSelect.value = options.has(previousPreset) ? previousPreset : '';
    if (catalog.status !== 'ready') {
      connectionStatus(catalog);
      if (catalog.status === 'connecting') setTimeout(() => connect(), 1000);
      return;
    }
    byId('retry').hidden = true;
    byId('mode').replaceChildren();
    for (const mode of catalog.modes) byId('mode').append(new Option(modes[mode] || mode, mode));
    if (catalog.modes.includes(previousMode)) byId('mode').value = previousMode;
    byId('route').value = previousRoute || 'board';
    serverReady = true;
    routeHelp();
    if (view === 'live' && !liveState) clearResult();
    lock(false);
    byId('connection').textContent = 'GPU 연결됨 · 보드 ' + (boardConfigured ? '명령 설정됨' : '미설정');
  } catch (error) {
    byId('retry').hidden = false;
    byId('connection').textContent = 'GPU 연결 확인 실패';
    serverReady = false;
    catalogMessage = error.message;
    lock(running);
    if (view === 'live' && !liveState) clearResult();
  }
}
byId('retry').addEventListener('click', () => connect(true));

function showInputs(input) {
  const holder = byId('captureInputs');
  holder.replaceChildren();
  if (!input?.activation || !input?.weight) return;
  const summary = element('p', 'Layer 31 입력 · Activation ' + (input.activation.bytes / 1048576) +
    ' MiB · Router weight ' + (input.weight.bytes / 1024) + ' KiB');
  summary.className = 'inputSummary';
  holder.append(summary);
}

function metric(holder, label, value) {
  const item = element('div', '');
  item.className = 'metric';
  item.append(element('small',label), element('b',String(value)));
  holder.append(item);
}

function showToken() {
  const field = byId('tokenIndex');
  const rows = inspection?.token_rows || [];
  const holder = byId('tokenData');
  holder.replaceChildren();
  if (field.value === '') return;
  const token = rows.find(row => row.token === Number(field.value));
  if (!token) return;
  token.ids.forEach((id, i) => {
    const row = element('tr','');
    const bits = token.gate_bits?.[i];
    const gate = token.gates[i];
    row.append(element('td',String(i+1)), element('td',String(id)),
      element('td',String(gate) + (Number.isInteger(bits) ? ' / 0x' + bits.toString(16).padStart(4,'0') : '')));
    if (token.reference_ids && token.reference_gate_bits) {
      const expected = token.reference_gate_bits[i].toString(16).padStart(4, '0');
      row.append(element('td', token.reference_ids[i] + ' / 0x' + expected));
    }
    holder.append(row);
  });
}

function drawBoard(board) {
  inspection = board;
  byId('inspector').hidden = !board;
  if (!board) return;
  const holder = byId('boardMetrics');
  holder.replaceChildren();
  metric(holder, '보드 반환', board.bytes.toLocaleString('ko-KR') + ' B');
  if (Number.isFinite(board.cycles)) metric(holder, 'PL 전체 사이클', board.cycles.toLocaleString('ko-KR'));
  if (Number.isFinite(board.pl_ms) && Number.isFinite(board.clock_hz)) {
    metric(holder, (board.clock_hz / 1e6) + ' MHz 환산', board.pl_ms.toFixed(3) + ' ms');
  }
  if (Number.isFinite(board.exact_rows)) metric(holder, 'ID·Gate 일치', board.exact_rows + ' / ' + board.rows);
  if (Number.isFinite(board.expert_set_matches)) metric(holder, 'Expert 집합 일치', board.expert_set_matches + ' / ' + board.rows);
  const chart = byId('expertChart');
  chart.replaceChildren();
  const counts = board.expert_counts || [];
  const max = Math.max(1,...counts);
  counts.forEach((count, i) => {
    const row = element('div','');
    row.className = 'barRow';
    const meter = document.createElement('meter');
    meter.min = 0; meter.max = max; meter.value = count;
    meter.setAttribute('aria-label','Expert ' + i + ' 배정 횟수');
    row.append(element('span','E' + i),meter,element('b',String(count)));
    chart.append(row);
  });
  const rows = board.token_rows || [];
  byId('referenceHeader').hidden = !rows[0]?.reference_ids;
  const differences = byId('differentTokens');
  differences.replaceChildren();
  const changed = rows.filter(row => row.reference_ids && row.ids.some((id, rank) =>
    id !== row.reference_ids[rank] || row.gate_bits[rank] !== row.reference_gate_bits[rank]));
  if (changed.length) {
    const select = document.createElement('select');
    select.setAttribute('aria-label', '기준과 다른 토큰 선택');
    select.append(new Option('차이 나는 토큰 ' + changed.length + '개', ''));
    for (const row of changed) select.append(new Option('토큰 ' + row.token, row.token));
    select.addEventListener('change', () => {
      if (select.value !== '') {
        byId('tokenIndex').value = select.value;
        showToken();
      }
      select.value = '';
    });
    differences.append(select);
  }
  byId('tokenIndex').max = rows.length ? rows[rows.length-1].token : 0;
  byId('tokenIndex').value = rows[0]?.token ?? 0;
  showToken();
}

function selectedCase() {
  return captures.find(item => item.id === byId('savedCase').value);
}

function renderCapture() {
  if (view !== 'saved') return;
  drawPipeline(null);
  const item = selectedCase();
  const selectedMode = byId('savedMode').value;
  const mode = item?.modes[selectedMode];
  const board = mode?.board;
  byId('error').hidden = true;
  byId('archived').hidden = true;
  byId('savedChoices').replaceChildren();
  byId('useSaved').disabled = !item;
  byId('savedStem').textContent = item?.question || captureError || '저장된 문항이 없습니다.';
  for (const [i,choice] of (item?.choices || []).entries()) {
    const li = element('li',''), label = element('span',letters[i]);
    label.className = 'tag';
    li.append(label,element('p',choice));
    byId('savedChoices').append(li);
  }
  showInputs(mode);
  drawBoard(board || null);
  byId('phase').textContent = board ? '저장된 실보드 출력' : '저장된 실보드 출력 없음';
  byId('detail').textContent = board ? board.run_id + '에서 회수한 Expert ID와 Gate입니다.'
    : '이 모드에서 확인한 실보드 반환값이 없습니다.';
  paintAnswers(mode?.baseline, board?.answer, item || {choices:[]}, board?.answer ? 'physical_board' : undefined);
  byId('baselineSource').textContent = mode?.baseline ? '저장된 소프트웨어 원본 평가' : 'GPU 원본 점수 미측정';
  byId('source').textContent = board?.answer ? '보드 출력에 연결된 GPU 후단' : '보드 출력에 연결된 GPU 후단 기록 없음';
  if (mode?.baseline && !board?.answer) byId('ties').textContent = '최고점 동점  |  원본 ' + showTie(mode.baseline) + '  /  라우터 경유 미측정';
  if (mode?.reference) {
    const result = mode.reference;
    const holder = byId('archiveRows');
    holder.replaceChildren();
    const row = element('tr','');
    row.append(element('th',modes[selectedMode]),element('td',result.label + (result.top_score_tied ? ' (동점)' : '')),
      ...result.logits.map(value=>element('td',String(value))));
    holder.append(row);
    byId('archiveOrigin').textContent = 'SW 배정의 예측 ' + result.label + '. ' + item.choices[letters.indexOf(result.label)] +
      ' · 최고점 동점 ' + showTie(result);
    byId('archived').hidden = false;
  }
  const measurements = byId('measurements');
  measurements.replaceChildren();
  for (const [k,v] of [['준비 입력 ID',mode?.request_id],['토큰 ID SHA-256',item?.input_sha256],
    ['Activation SHA-256',mode?.activation?.sha256],['Router weight SHA-256',mode?.weight?.sha256],
    ['준비 입력 요청 SHA-256',mode?.request_sha256],['실보드 실행 ID',board?.run_id],
    ['보드 요청 SHA-256',board?.request_sha256],['보드 반환 SHA-256',board?.payload_sha256],
    ['GPU가 소비한 출력 SHA-256',board?.answer?.payload_sha256],
    ['출력 SHA-256 대조',board?.answer?.payload_sha256 && board?.payload_sha256 ?
      (board.answer.payload_sha256 === board.payload_sha256 ? '일치' : '불일치') : null],
    ['PL 클록 근거',board?.clock_source]]) {
    if (v != null) measurements.append(element('dt',k),element('dd',String(v)));
  }
  byId('trace').textContent = mode ? JSON.stringify({case_id:item.id,mode:selectedMode,request_id:mode.request_id,
    board_run_id:board?.run_id ?? null,board_response_sha256:board?.payload_sha256 ?? null,
    gpu_answer:board?.answer ?? null},null,2) : '저장된 기록이 없습니다.';
}

function selectCapture() {
  const item = selectedCase();
  const picker = byId('savedMode');
  picker.replaceChildren();
  const entries = Object.entries(item?.modes || {});
  for (const [mode, data] of entries) picker.append(new Option((modes[mode] || mode) + (data.board ? ' · 실보드 기록' : ''),mode));
  const selected = entries.find(([, data])=>data.board);
  if (selected) picker.value = selected[0];
  renderCapture();
}

function setView(next) {
  if (running) return;
  view = next;
  const saved = next === 'saved';
  byId('savedForm').hidden = !saved;
  byId('liveForm').hidden = saved;
  byId('savedTab').setAttribute('aria-pressed',String(saved));
  byId('liveTab').setAttribute('aria-pressed',String(!saved));
  byId('archived').open = false;
  if (saved) renderCapture();
  else if (liveState) { showArchive(); render(liveState.state, liveState.input); }
  else clearResult();
  routeHelp();
  lock(false);
}

byId('savedCase').addEventListener('change',selectCapture);
byId('savedMode').addEventListener('change',renderCapture);
byId('tokenIndex').addEventListener('input',showToken);
byId('useSaved').addEventListener('click',()=>{
  const item = selectedCase();
  if (!item) return;
  const presets = byId('preset');
  if (!Array.from(presets.options).some(option => option.value === item.id)) {
    presets.append(new Option(item.id, item.id));
    options.set(item.id, {...item, regression: true});
  }
  presets.value = item.id;
  byId('stem').value = item.question;
  letters.forEach((l,i)=>{byId('choice'+l).value = item.choices[i];});
  byId('gold').value = item.gold || '';
  byId('mode').value = byId('savedMode').value;
  byId('route').value = 'board';
  liveState = null;
  setView('live');
  byId('stem').focus();
});

async function loadCaptures() {
  try {
    const data = await api('/api/captures');
    captures = data.cases || [];
    captureError = data.error || '';
    const picker = byId('savedCase');
    picker.replaceChildren();
    for (const item of captures) picker.append(new Option(item.id,item.id));
    const physical = captures.find(item=>Object.values(item.modes).some(mode=>mode.board));
    if (physical) picker.value = physical.id;
    selectCapture();
    if (captureError && view === 'saved') showError(captureError);
  } catch (err) {
    captureError = '저장 기록을 읽지 못했습니다. ' + err.message;
    renderCapture();
  }
}
if (!document.documentElement.hasAttribute('data-public-archive')) {
  byId('savedTab').addEventListener('click',()=>setView('saved'));
  byId('liveTab').addEventListener('click',()=>setView('live'));
  loadCaptures();
  connect();
}
