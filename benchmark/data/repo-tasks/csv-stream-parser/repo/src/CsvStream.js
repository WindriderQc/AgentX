// Incremental CSV parser: push() returns the rows completed by a chunk.
class CsvStream {
  constructor() {
    this.pending = '';
  }

  push(chunk) {
    const lines = (this.pending + chunk).split('\n');
    this.pending = lines.pop();
    return lines.map((line) => this.parse(line));
  }

  end() {
    return this.pending ? [this.parse(this.pending)] : [];
  }

  parse(line) {
    return line.split(',').map((field) => field.replace(/^"|"$/g, ''));
  }
}

module.exports = CsvStream;
