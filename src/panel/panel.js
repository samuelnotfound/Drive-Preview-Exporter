const pdf = document.querySelector('#pdf');
const video = document.querySelector('#video');
const print = document.querySelector('#print');
const play = document.querySelector('#play');
const paper = document.querySelector('.paper');
const scene = document.querySelector('.scene');
const time = document.querySelector('.time');
const printStatus = document.querySelector('#print-status');
const tvStatus = document.querySelector('#tv-status');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
let printing;
let frame = 0;
let elapsed = 0;
let started = 0;
function stopTV() {
  cancelAnimationFrame(frame);
  frame = 0;
  play.textContent = elapsed >= 8000 ? 'Replay sample' : elapsed ? 'Resume sample' : 'Play sample';
}
function updateTV(now) {
  elapsed = Math.min(8000, now - started);
  time.textContent = '00:' + String(Math.floor(elapsed / 1000)).padStart(2, '0');
  scene.style.setProperty('--pan', (elapsed / 8000 * 12) + '%');
  scene.style.setProperty('--sun-y', (elapsed / 8000 * 95) + '%');
  if (elapsed < 8000) frame = requestAnimationFrame(updateTV);
  else { stopTV(); tvStatus.textContent = 'Last sample frame'; }
}
play.addEventListener('click', () => {
  if (frame) { stopTV(); tvStatus.textContent = 'Sample paused'; return; }
  if (elapsed >= 8000) elapsed = 0;
  started = performance.now() - elapsed;
  tvStatus.textContent = 'Playing sample animation';
  play.textContent = 'Pause sample';
  frame = requestAnimationFrame(updateTV);
});
print.addEventListener('click', () => {
  printing?.cancel();
  printStatus.textContent = 'Printing sample page…';
  printing = paper.animate([{transform:'translateY(-101%)'},{transform:'translateY(0)'}],
    {duration:reduced.matches ? 0 : 1900,easing:'ease-out'});
  printing.onfinish = () => { printStatus.textContent = 'Sample page printed'; };
});
const modes = document.querySelectorAll('nav button');
for (const mode of modes) {
  mode.addEventListener('click', () => {
    for (const button of modes) button.setAttribute('aria-pressed', String(button === mode));
    pdf.hidden = mode.id !== 'pdf-mode';
    video.hidden = !pdf.hidden;
    if (video.hidden && frame) { stopTV(); tvStatus.textContent = 'Sample paused'; }
  });
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden && frame) { stopTV(); tvStatus.textContent = 'Sample paused'; }
});
