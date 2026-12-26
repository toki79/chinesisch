// Läuft im Audio-Thread und reicht den Ton des Mikrofons in Blöcken weiter.
registerProcessor('aufnahme', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(1024);
    this.used = 0;
  }

  process([[channel]]) {
    if (!channel) return true;
    this.block.set(channel, this.used);
    this.used += channel.length;
    if (this.used === this.block.length) {
      this.port.postMessage(this.block);
      this.used = 0;
    }
    return true;
  }
});
