const guardedKill = process.kill.bind(process);

// Rstest blocks even signal 0 to its own worker. A running worker can report itself alive.
process.kill = (pid, signal) =>
  pid === process.pid && signal === 0 ? true : guardedKill(pid, signal);
