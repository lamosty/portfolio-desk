// Invented parser hang, owned and terminated by the parent deadline.
self.onmessage = () => { setInterval(() => {}, 1000); };
