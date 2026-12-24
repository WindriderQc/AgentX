const { order } = require('./graph');

// Assigns a start time and a worker to every task.
function plan(tasks, workers) {
  const free = Array(workers).fill(0);
  return order(tasks).map((task, index) => {
    const worker = index % workers;
    const start = free[worker];
    free[worker] = start + task.duration;
    return { id: task.id, worker, start, end: free[worker] };
  });
}

module.exports = plan;
