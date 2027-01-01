// Render a static, theme-aware landscape. The paths are expressed as fractions
// of the surface, so changing orientation preserves the horizon and the light.
function paint(canvas) {
  const { clientWidth: width, clientHeight: height } = canvas;
  if (!width || !height) return;
  const scale = Math.min(2, devicePixelRatio);
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d');
  ctx.scale(scale,scale);
  const dark = document.documentElement.dataset.theme === 'dark';
  const compact = height < 200;
  const hue = {purple:260, orange:24, teal:177}[document.documentElement.dataset.accent] || 218;
  const color = (light, alpha, saturation = 44) => `hsla(${hue},${saturation}%,${light}%,${alpha})`;

  // Stable grain prevents the landscape jumping when the view is resized.
  let seed = 127;
  function noise() {
    seed = Math.imul(1664525, seed) + 1013904223 | 0;
    return (seed >>> 0) / 4294967296;
  }

  const x = width * (compact ? .59 : .71);
  const y = height * (compact ? .36 : .255);
  const radius = height * (compact ? .096 : .054);
  const glow = ctx.createRadialGradient(x, y, 0, x, y, width * .81);
  glow.addColorStop(0, color(dark ? 53 : 79, dark ? .3 : .41));
  glow.addColorStop(.58, color(dark ? 36 : 86, dark ? .18 : .28));
  glow.addColorStop(1, color(65,0));
  ctx.fillStyle = glow;
  ctx.fillRect(0,0,width,height);
  ctx.fillStyle = dark ? '#e5ecfff2' : '#fff';
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, 2 * Math.PI);
  ctx.fill();

  function ridge(elevation, light, opacity) {
    ctx.beginPath();
    ctx.moveTo(0,height);
    // Layer ridges at different wavelengths to break up the silhouette.
    const phase = noise() * 6;
    for (let i=0; i<=width; i++) {
      const t = i / width;
      const distance = t * (elevation.length - 1);
      const point = Math.min(elevation.length - 2, Math.floor(distance));
      const progress = (1 - Math.cos((distance - point) * Math.PI)) / 2;
      let level = elevation[point] + progress * (elevation[point + 1] - elevation[point]);
      for (let octave = 1; octave <= 32; octave *= 2) {
        level += .023 * Math.sin(t * 43 * octave + phase * octave) / octave;
      }
      ctx.lineTo(i, height * level);
    }
    ctx.lineTo(width,height);
    ctx.closePath();
    const mist = ctx.createLinearGradient(0,height*.31,0,height*.86);
    mist.addColorStop(0,color(light,opacity));
    mist.addColorStop(1,color(light,0));
    ctx.fillStyle = mist;
    ctx.fill();
  }
  ridge([.42,.39,.46,.43,.51,.55,.49,.5,.4,.35,.35,.29,.26],dark ? 74 : 62,.2);
  ridge([.3,.46,.42,.5,.62,.66,.61,.56,.51,.45,.46,.38,.35],dark ? 20 : 54,.38);
  ridge([.49,.57,.53,.63,.68,.76,.73,.64,.69,.59,.56,.44,.41],dark ? 16 : 43,.4);

  if (dark) {
    for (let i=0; i<width*height/2400; i++) {
      const size = .5 + noise() * 1.1;
      ctx.fillStyle = color(95,.25 + noise() * .52);
      ctx.fillRect(noise()*width,noise()*height*.48,size,size);
    }
  }

  // The dot screen keeps the mountain edges soft, including at 1x scale.
  ctx.fillStyle = color(dark ? 91 : 26, dark ? .18 : .19);
  const spacing = compact ? 3 : 4;
  for (let i = 0; i < width; i+=spacing) {
    const start = height * (.49 + .19*Math.sin(Math.PI*i/width) + .06*Math.sin(13*i/width));
    for (let j = start; j<height; j+=spacing) {
      const size = noise()*1.5;
      ctx.fillRect(i,j + noise(),size,size);
    }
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
