// Compartilha o espaçamento e o login entre chamadas da mesma instância.
const createRequestPacer = ({ interval = 400, now = Date.now,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) => {
  let nextStart = 0;
  return async () => {
    const current = now();
    const start = Math.max(current, nextStart);
    nextStart = start + interval;
    if (start > current) await wait(start - current);
  };
};

const singleFlight = (callback) => {
  let pending = null;
  return (...args) => {
    if (!pending) pending = Promise.resolve().then(() => callback(...args))
      .finally(() => { pending = null; });
    return pending;
  };
};

module.exports = { createRequestPacer, singleFlight };
