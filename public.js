'use strict';

// The Pages export uses the same inspection and answer views as the connected host.
async function openPublicArchive() {
  const data = await api('./archive.json');
  const picker = byId('savedCase');
  const pickers = picker.closest('.pair');
  const buttons = byId('exampleList');
  pickers.after(buttons);
  byId('useSaved').parentElement.hidden = true;
  const examples = data.examples.map(item => ({...item, modes: {}}));
  captures = [...data.cases, ...examples];
  const physical = data.cases.find(item => Object.values(item.modes).some(mode => mode.board));
  let savedId = (physical || data.cases[0]).id;
  let exampleId = examples[0].id;
  picker.addEventListener('change', () => { savedId = picker.value; });

  function selectExample(id) {
    exampleId = id;
    picker.value = id;
    for (const button of buttons.children) {
      button.setAttribute('aria-pressed', String(button.value === id));
    }
    selectCapture();
    byId('phase').textContent = '실장비 측정 전';
    byId('detail').textContent = '이 예시는 기준 정답을 제공합니다. GPU와 보드를 거친 답과 지연 시간은 아직 측정하지 않았습니다.';
  }

  for (const item of examples) {
    const button = element('button', item.title);
    button.type = 'button';
    button.value = item.id;
    button.addEventListener('click', () => selectExample(item.id));
    buttons.append(button);
  }

  function showGroup(isExample) {
    const items = isExample ? examples : data.cases;
    picker.replaceChildren(...items.map(item => new Option(item.title || item.id, item.id)));
    buttons.hidden = !isExample;
    pickers.hidden = isExample;
    byId('savedTab').setAttribute('aria-pressed', String(!isExample));
    byId('liveTab').setAttribute('aria-pressed', String(isExample));
    byId('archived').open = false;
    if (isExample) selectExample(exampleId);
    else {
      picker.value = savedId;
      selectCapture();
    }
  }
  byId('savedTab').addEventListener('click', () => showGroup(false));
  byId('liveTab').addEventListener('click', () => showGroup(true));
  showGroup(false);
}

openPublicArchive().catch(error => {
  byId('phase').textContent = '공개 기록을 읽지 못했습니다';
  byId('savedStem').textContent = '페이지를 새로고침해 주세요.';
  showError(error.message);
});
