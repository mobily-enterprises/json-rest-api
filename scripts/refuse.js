// Ends a script given arguments or settings it cannot use: the message alone on standard error, with no
// stack trace, and a non-zero exit. Call it before the script has made anything that needs cleaning up.
export function refuse (message) {
  console.error(message)
  process.exit(1)
}
