// Added to a prepared scene for its proof render only: frame n of the renderer shows the scene at times[n].
// It runs right after the typography runtime and must never throw into the scene.
(() => {
  const times = __PROOF_TIMES__, fps = 30;
  const timed = draw => t => draw(times[Math.min(times.length - 1, Math.round(t * fps))]);
  const trusted = Object.getOwnPropertyDescriptor(window, 'render');
  const proof = timed(trusted.get());
  let assigned = false;
  Object.defineProperty(window, 'render', {
    configurable: true,
    get: () => assigned ? proof : trusted.get(),
    set: value => { assigned = typeof value === 'function'; trusted.set(value); },
  });
  // A classic `function render` replaces the accessor above with a plain property, and the scene may assign it again later.
  let plain;
  const wrap = () => {
    const own = Object.getOwnPropertyDescriptor(window, 'render');
    if (own && typeof own.value === 'function' && own.value !== plain) Reflect.set(window, 'render', plain = timed(own.value));
  };
  addEventListener('load', () => { wrap(); setInterval(wrap, 5); });
})();
