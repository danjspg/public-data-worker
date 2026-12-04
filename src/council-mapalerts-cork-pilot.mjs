// The pilot deliberately uses the identical acquisition and validation path
// as the scheduled worker, without connecting to any database.
process.argv.push("--dry-run");
await import("./council-mapalerts-cork-sync.mjs");
