import gsap from 'gsap';
import { h, icon } from './ui.js';

// The floating dock at the bottom of every page. GSAP does the moving, and only a little:
//  - the icon you point at lifts a few pixels and fills from the bottom; the page you are on stays filled;
//  - one tooltip glides from icon to icon instead of blinking on and off.
// With "reduce motion" on (or a small device, see main.js) nothing moves: fills and tooltips switch instantly.
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.hasAttribute('data-lite');

export function createDock() {
  const dock = h('nav', { class: 'dock', 'aria-label': 'Main' });
  const tipText = h('span');
  const tip = h('div', { class: 'dock-tip', 'aria-hidden': 'true' }, tipText);
  const anchor = h('div', { class: 'dock-anchor' }, tip, dock);
  const wrap = h('div', { class: 'dock-wrap' }, anchor);

  let nodes = [], sig = '', active = '', entered = false, tipShown = false;
  const fills = (n) => n.querySelectorAll('.dock-fill, .dock-on');

  function lift(n) { // fill rises from the bottom edge; `on` marks the solid fill of the current page
    const solid = n.classList.contains('is-active');
    gsap.to(n.querySelector('.dock-fill'), { scaleY: solid || n.dataset.hover ? 1 : 0, duration: reduced() ? 0 : 0.22, ease: 'power2.out', overwrite: 'auto' });
    gsap.to(n.querySelector('.dock-on'), { scaleY: solid ? 1 : 0, duration: reduced() ? 0 : 0.26, ease: 'power2.out', overwrite: 'auto' });
    gsap.to(n.querySelector('svg'), { fillOpacity: solid ? 0.28 : n.dataset.hover ? 0.2 : 0, duration: reduced() ? 0 : 0.2, overwrite: 'auto' });
  }

  function showTip(n) {
    const cx = n.offsetLeft + n.offsetWidth / 2 + dock.offsetLeft;
    tipText.textContent = n.dataset.label;
    const first = !tipShown;
    tipShown = true;
    gsap.to(tip, { x: cx, xPercent: -50, y: -3, autoAlpha: 1, duration: first || reduced() ? 0 : 0.2, ease: 'power2.out', overwrite: 'auto' });
  }
  function hideTip() {
    tipShown = false;
    gsap.to(tip, { autoAlpha: 0, y: 2, duration: reduced() ? 0 : 0.12, overwrite: 'auto' });
  }

  function build(items) {
    nodes = items.map((it) => {
      const kid = [h('span', { class: 'dock-fill' }), h('span', { class: 'dock-on' }), h('span', { class: 'dock-ic' }, icon(it.icon))];
      const props = { class: 'dock-item', 'aria-label': it.label, 'data-id': it.id, 'data-label': it.label };
      const n = it.href ? h('a', { ...props, href: it.href }, kid) : h('button', { ...props, type: 'button', onclick: it.onclick }, kid);
      n.addEventListener('pointerenter', (e) => { if (e.pointerType !== 'mouse') return; n.dataset.hover = '1'; lift(n); showTip(n); gsap.to(n, { y: -2, duration: reduced() ? 0 : 0.18, ease: 'power2.out', overwrite: 'auto' }); });
      n.addEventListener('pointerleave', () => { delete n.dataset.hover; lift(n); gsap.to(n, { y: 0, duration: reduced() ? 0 : 0.18, ease: 'power2.out', overwrite: 'auto' }); });
      n.addEventListener('focus', () => { if (n.matches(':focus-visible')) { n.dataset.hover = '1'; lift(n); showTip(n); } });
      n.addEventListener('blur', () => { delete n.dataset.hover; lift(n); hideTip(); });
      gsap.set(fills(n), { scaleY: 0, transformOrigin: '50% 100%' });
      return n;
    });
    dock.replaceChildren(...nodes.flatMap((n, i) => (items[i].gap ? [h('span', { class: 'dock-sep', 'aria-hidden': 'true' }), n] : [n])));
  }

  dock.addEventListener('pointerleave', hideTip);

  return {
    el: wrap,
    /** items: [{id, label, icon, href | onclick, gap?}]; the dock is rebuilt only when the set of items changes. */
    update(items, activeId) {
      const next = items.map((i) => i.id).join();
      if (next !== sig) {
        sig = next; build(items);
        if (!entered && !reduced()) gsap.from(anchor, { y: 24, autoAlpha: 0, duration: 0.45, ease: 'power2.out', clearProps: 'opacity,visibility,transform' });
        entered = true;
      }
      active = activeId;
      for (const n of nodes) {
        const on = n.dataset.id === active;
        if (on === n.classList.contains('is-active')) continue;
        n.classList.toggle('is-active', on);
        on ? n.setAttribute('aria-current', 'page') : n.removeAttribute('aria-current');
        lift(n);
      }
    },
  };
}
