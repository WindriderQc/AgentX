// Evaluates an arithmetic expression held in a string.
function evaluate(text) {
  const tokens = text.match(/\d+(\.\d+)?|[-+*/^()]/g) || [];
  let index = 0;

  function primary() {
    const token = tokens[index++];
    if (token === '(') {
      const value = sum();
      index++;
      return value;
    }
    return Number(token);
  }

  function product() {
    let value = primary();
    while (['*', '/', '^'].includes(tokens[index])) {
      const operator = tokens[index++];
      const right = primary();
      if (operator === '*') value *= right;
      else if (operator === '/') value /= right;
      else value **= right;
    }
    return value;
  }

  function sum() {
    let value = product();
    while (['+', '-'].includes(tokens[index])) {
      value = tokens[index++] === '+' ? value + product() : value - product();
    }
    return value;
  }

  return sum();
}

module.exports = evaluate;
