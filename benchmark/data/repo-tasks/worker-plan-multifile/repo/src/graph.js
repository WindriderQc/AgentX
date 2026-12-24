// Orders tasks so that every task follows its dependencies.
function order(tasks) {
  const done = [];
  function visit(task) {
    if (done.includes(task)) return;
    for (const id of task.needs) visit(tasks.find((other) => other.id === id));
    done.push(task);
  }
  tasks.forEach(visit);
  return done;
}

module.exports = { order };
