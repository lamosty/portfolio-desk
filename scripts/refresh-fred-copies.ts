// Older schedules may still invoke this path during an upgrade. Never refresh or touch old copies.
if (import.meta.main) {
  console.error("FRED copy refresh is retired. Remove this schedule. FRED is available only during a live request.");
  process.exitCode = 2;
}
