// One static layer per screen. CSS moves the layer on entry, so typing and
// scrolling don't require re-painting the curves on every frame.
function paint(canvas) {
  const { clientWidth: width, clientHeight: height } = canvas;
  if (!width || !height) return;
  const scale = Math.min(2, devicePixelRatio);
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d');
  ctx.scale(scale,scale);
  const dark = document.documentElement.dataset.theme === 'dark';
  const hue = {purple:260, orange:24, teal:177}[document.documentElement.dataset.accent] || 218;
  const color = (offset,light,alpha) => 'hsla(' + (hue+offset) + ',98%,' + light + '%,' + alpha + ')';
  const gate = canvas.parentElement.id === 'gate';
  const glow = ctx.createRadialGradient(width*.61,height*.33,0,width*.61,height*.33,Math.max(width,height)*.58);
  glow.addColorStop(0,color(4,58,dark ? .33 : .20));
  glow.addColorStop(1,color(4,58,0));
  ctx.fillStyle = glow;
  ctx.fillRect(0,0,width,height);
  function ribbon(start,control1,control2,end,twist,offset,strength) {
    for (let i=0; i<128; i++) {
      const t = i/127;
      const alpha = strength * (1-t)**2 * (i === 0 ? .55 : .044 + .042 * Math.cos(i*.83));
      if (alpha < .004) continue;
      ctx.strokeStyle = color(offset+18*t, i === 0 ? 68 : 60, alpha);
      ctx.lineWidth = i === 0 ? .85 : Math.max(.85,height/320);
      ctx.beginPath();
      ctx.moveTo(-2,height*(start+t*.32));
      ctx.bezierCurveTo(width*.35,height*(control1-t*.23),
        width*.65,height*(control2+t*twist),width+2,height*(end+t*.45));
      ctx.stroke();
    }
  }
  if (gate) {
    ribbon(.26,.64,.04,.32,.6,9,.85);
    ribbon(.35,.76,.30,.15,-.17,-2,.86);
    ribbon(.77,.24,.64,.13,.32,-13,.57);
  } else {
    ribbon(.23,.72,.13,.25,.5,10,.88);
    ribbon(.49,.74,.12,.17,-.18,0,.9);
    ribbon(.66,.32,.66,.01,.25,-14,.56);
  }
}

export function setupSilk() {
  const canvases = document.querySelectorAll('.silk');
  const observer = new ResizeObserver(entries => {
    for (const {target} of entries) paint(target);
  });
  canvases.forEach(canvas => observer.observe(canvas));
  return () => canvases.forEach(paint);
}
