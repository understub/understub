// A feature opts in by key. No lookup, storage or tracking at script load.
(() => {
  const site = location.hostname.replace(/^www\./, "");
  window.scalableFlag = async (key) => {
    if (typeof key !== "string" || !/^[a-z][a-z0-9-]{0,59}$/.test(key)) return false;
    try {
      const result = await fetch("https://read.flags.tools.scalable.dk/" + site + "/" + key, {
        credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(1500),
      });
      return result.ok && (await result.json()) === true;
    } catch {
      return false;
    }
  };
})();
