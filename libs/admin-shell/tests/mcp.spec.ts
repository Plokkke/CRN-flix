import { handleMessage } from '../src/mcp';
import { shellTools } from '../src/tools';

const info = { name: 'crn-flix', version: '1.0.0', instructions: 'Read before you act' };

describe('handleMessage', () => {
  const evaluate = jest.fn();
  const tools = shellTools(evaluate);
  const send = (message: object) => handleMessage(JSON.stringify({ jsonrpc: '2.0', ...message }), info, tools);

  it('answers initialize with the client protocol version, the tools capability and the instructions', async () => {
    const response = await send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });

    expect(response?.result).toMatchObject({
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'crn-flix' },
      instructions: 'Read before you act',
    });
  });

  it('does not answer notifications', async () => {
    await expect(send({ method: 'notifications/initialized' })).resolves.toBeNull();
  });

  it('lists the run and query tools', async () => {
    const response = await send({ id: 2, method: 'tools/list' });

    expect((response?.result as { tools: { name: string }[] }).tools.map(({ name }) => name)).toEqual(['run', 'query']);
  });

  it('returns what the process answered as text, a failure as an error result', async () => {
    evaluate.mockResolvedValueOnce('42').mockRejectedValueOnce(new Error('ReferenceError: x is not defined'));

    const ok = await send({ id: 3, method: 'tools/call', params: { name: 'run', arguments: { code: 'return 42;' } } });
    const ko = await send({ id: 4, method: 'tools/call', params: { name: 'run', arguments: { code: 'return x;' } } });

    expect(ok?.result).toEqual({ content: [{ type: 'text', text: '42' }] });
    expect(ko?.result).toEqual({
      content: [{ type: 'text', text: 'ReferenceError: x is not defined' }],
      isError: true,
    });
    expect(evaluate).toHaveBeenCalledWith(expect.stringContaining('return 42;'), 60_000);
  });

  it('caps the timeout and refuses empty code', async () => {
    evaluate.mockResolvedValue('ok');

    await send({
      id: 5,
      method: 'tools/call',
      params: { name: 'query', arguments: { sql: 'SELECT 1', timeoutSeconds: 9999 } },
    });
    const empty = await send({ id: 6, method: 'tools/call', params: { name: 'run', arguments: { code: ' ' } } });

    expect(evaluate).toHaveBeenCalledWith(expect.stringContaining('SELECT 1'), 600_000);
    expect(empty?.result).toMatchObject({ isError: true });
  });

  it('answers an unknown method with a JSON-RPC error', async () => {
    const response = await send({ id: 7, method: 'resources/list' });

    expect(response?.error).toEqual({ code: -32601, message: 'Method not found: resources/list' });
  });
});
