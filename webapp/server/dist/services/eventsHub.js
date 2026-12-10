export class EventsHub {
    clients = new Map();
    addClient(id, reply) {
        reply.raw.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
        });
        reply.raw.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        this.clients.set(id, { id, reply });
    }
    removeClient(id) {
        this.clients.delete(id);
    }
    broadcast(event, data) {
        const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        for (const [id, client] of this.clients.entries()) {
            try {
                client.reply.raw.write(payload);
            }
            catch {
                this.clients.delete(id);
            }
        }
    }
}
