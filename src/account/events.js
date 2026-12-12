// 按订阅顺序发布变化，允许在回调中安全取消订阅。
let listeners = [];

export function onChange(fn) {
  listeners.push(fn);
  return () => { listeners = listeners.filter(item => item !== fn); };
}

export function emit(event) {
  for (const fn of listeners) {
    try { fn(event || {}); } catch (err) { console.warn(err); }
  }
}
