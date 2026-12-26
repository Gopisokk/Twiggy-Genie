import {
  runGenieTurn,
  sanitizeToolTraceForClient,
  type GenieUiAction,
} from '@twiggy/agent';
import { AppError, getLatestPendingConfirmation, viewCart } from '@twiggy/commerce';
import { prisma } from '@twiggy/database';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';

const ChatRequestSchema = z.object({
  conversationId: z.string().min(1).optional(),
  message: z.string().max(2000).default(''),
  action: z
    .enum(['CONFIRM_ORDER', 'APPROVE_HIGH_VALUE', 'CANCEL_PREVIEW'])
    .optional(),
  idempotencyKey: z.string().trim().min(6).max(120).optional(),
  stream: z.boolean().optional().default(true),
});

export async function registerAgentRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/conversations', async (request) => {
    const auth = await requireAuth(request);
    const conversations = await prisma.conversation.findMany({
      where: { userId: auth.userId },
      orderBy: { updatedAt: 'desc' },
      take: 25,
      select: {
        id: true,
        title: true,
        state: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    return { conversations };
  });

  app.get('/api/conversations/:id', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ id: z.string().min(1) }).parse(request.params);
    const conversation = await prisma.conversation.findFirst({
      where: { id: params.id, userId: auth.userId },
      include: {
        messages: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!conversation) {
      throw new AppError('CONVERSATION_NOT_FOUND', 404, 'Conversation not found.');
    }

    const [cart, pendingConfirmation] = await Promise.all([
      viewCart(auth),
      getLatestPendingConfirmation(auth),
    ]);

    return { conversation, cart, pendingConfirmation };
  });

  app.delete('/api/conversations/:id', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ id: z.string().min(1) }).parse(request.params);
    const deleted = await prisma.conversation.deleteMany({
      where: { id: params.id, userId: auth.userId },
    });
    if (deleted.count === 0) {
      throw new AppError('CONVERSATION_NOT_FOUND', 404, 'Conversation not found.');
    }
    return { deleted: true };
  });

  app.post('/api/chat', async (request, reply) => {
    const auth = await requireAuth(request);
    const body = ChatRequestSchema.parse(request.body);
    const wantsSse =
      body.stream !== false &&
      (request.headers.accept?.includes('text/event-stream') ?? false);

    if (!wantsSse) {
      const result = await runGenieTurn({
        auth,
        message: body.message,
        conversationId: body.conversationId,
        action: body.action as GenieUiAction | undefined,
        idempotencyKey: body.idempotencyKey,
      });
      return reply.status(200).send({
        ...result,
        toolTraces: result.toolTraces.map(sanitizeToolTraceForClient),
      });
    }

    const streamAbort = new AbortController();
    request.raw.on('close', () => {
      if (!reply.raw.writableEnded) {
        streamAbort.abort();
      }
    });

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': request.headers.origin ?? '*',
    });
    reply.hijack();

    let sseSeq = 0;
    const writeEvent = (event: string, data: unknown) => {
      if (!reply.raw.writableEnded) {
        sseSeq += 1;
        reply.raw.write(
          `id: ${sseSeq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
        );
      }
    };

    try {
      const result = await runGenieTurn({
        auth,
        message: body.message,
        conversationId: body.conversationId,
        action: body.action as GenieUiAction | undefined,
        idempotencyKey: body.idempotencyKey,
        abortSignal: streamAbort.signal,
        callbacks: {
          onPhaseChange: (phase) => writeEvent('phase', phase),
          onStateChange: (state) => writeEvent('state', { state }),
          onTextDelta: (delta) => writeEvent('text_delta', { delta }),
          onToolStart: (trace) =>
            writeEvent('tool_start', { trace: sanitizeToolTraceForClient(trace) }),
          onToolTrace: (trace) =>
            writeEvent('tool_trace', { trace: sanitizeToolTraceForClient(trace) }),
          onCartUpdate: (cart) => writeEvent('cart', { cart }),
          onPreviewReady: (preview) => writeEvent('preview', { preview }),
          onOrderPlaced: (order) => writeEvent('order', { order }),
        },
      });
      writeEvent('done', {
        ...result,
        toolTraces: result.toolTraces.map(sanitizeToolTraceForClient),
      });
    } catch (err) {
      if (streamAbort.signal.aborted) {
        writeEvent('cancelled', { message: 'Stream cancelled by client.' });
      } else {
        const message =
          err instanceof Error ? err.message : 'Genie encountered an error.';
        writeEvent('error', { message });
      }
    } finally {
      if (!reply.raw.writableEnded) {
        reply.raw.end();
      }
    }
  });
}
