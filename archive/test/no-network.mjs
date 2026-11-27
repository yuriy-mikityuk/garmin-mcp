// Preloaded into every CLI process the tests start: a test must never reach Garmin,
// even if the code under test is broken in a way that gets it as far as a request.
globalThis.fetch = () => Promise.reject(new Error("tests do not talk to the network"));
