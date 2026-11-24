// Storage services now and then fail a request for no reason, and answer a burst of parallel requests worse than a trickle.
// Both made the site show "Something went wrong" at random. Every storage call goes through here: at most `max` at once per
// server instance, and a failed one is tried again a few times with a growing, jittered pause before anyone is told.
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function limiter(max) {
  let running = 0;
  const waiting = [];
  const pump = () => {
    while (running < max && waiting.length) {
      running++;
      waiting.shift()();
    }
  };
  return (fn) => new Promise((resolve, reject) => {
    waiting.push(() => fn().then(resolve, reject).finally(() => { running--; pump(); }));
    pump();
  });
}

// fn(attempt) is called until it returns; the last error is thrown. Our own bad input (TypeError) is never retried.
export async function retrying(fn, { tries = 4, base = 70 } = {}) {
  for (let i = 0; ; i++) {
    try { return await fn(i); } catch (e) {
      if (e instanceof TypeError || i >= tries - 1) throw e;
      await sleep(base * 3 ** i + Math.random() * base);
    }
  }
}
