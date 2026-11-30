// Microphone permission helper page (src/permissions/permissions.html?for=mic).
// Offscreen documents cannot show permission prompts, so the extension origin gets mic access here once.
const $ = id => document.getElementById(id);

function show(which) {
  for (const s of ['ask', 'ok', 'denied']) $(`state-${s}`).hidden = s !== which;
}

async function request() {
  const btn = $('grant');
  btn.disabled = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach(t => t.stop());
    show('ok');
  } catch (e) {
    if (e?.name === 'NotFoundError' || e?.name === 'OverconstrainedError') {
      $('denied-title').textContent = 'Mikrofon bulunamadı.';
      $('denied-text').textContent = 'Bilgisayarınıza bağlı bir mikrofon algılanmadı. Mikrofonu bağlayıp tekrar deneyin.';
    } else {
      $('denied-title').textContent = 'Mikrofon izni verilmedi.';
    }
    show('denied');
  } finally {
    btn.disabled = false;
  }
}

async function init() {
  $('grant').addEventListener('click', request);
  $('retry').addEventListener('click', request);
  try {
    const p = await navigator.permissions.query({ name: 'microphone' });
    const apply = () => {
      if (p.state === 'granted') show('ok');
      else if (p.state === 'denied') show('denied');
      else show('ask');
    };
    apply();
    p.addEventListener('change', apply);
  } catch {
    show('ask');
  }
}

init();
