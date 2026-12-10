import type { FastifyReply } from 'fastify';

type SseClient = {
  id: string;
  reply: FastifyReply;
};

export class EventsHub {
  private clients = new Map<string, SseClient>();

  addClient(id: string, reply: FastifyReply): void {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    reply.raw.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    this.clients.set(id, { id, reply });
  }

  removeClient(id: string): void {
    this.clients.delete(id);
  }

  broadcast(event: string, data: unknown): void {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const [id, client] of this.clients.entries()) {
      try {
        client.reply.raw.write(payload);
      } catch {
        this.clients.delete(id);
      }
    }
  }
}
