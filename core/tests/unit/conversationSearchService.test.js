jest.mock('../../models/Conversation', () => ({
  aggregate: jest.fn()
}));

jest.mock('../../config/logger', () => ({
  error: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn()
}));

const Conversation = require('../../models/Conversation');
const logger = require('../../config/logger');
const { searchConversations } = require('../../src/services/conversationSearchService');

describe('conversationSearchService', () => {
  beforeEach(() => {
    Conversation.aggregate.mockReset();
  });

  it('keeps $text in the first match and shares the view for pagination and count', async () => {
    Conversation.aggregate.mockResolvedValue([{ results: [{ _id: 'conversation-1' }], counts: [{ total: 3 }] }]);
    const result = await searchConversations({ userId: 'default', query: '  smoke test  ', limit: 2, page: 2 });
    expect(result.data.pagination).toMatchObject({ currentPage: 2, totalPages: 2, totalResults: 3 });
    expect(result.data.results).toEqual([{ _id: 'conversation-1' }]);
    expect(Conversation.aggregate).toHaveBeenCalledTimes(1);
    const [pipeline] = Conversation.aggregate.mock.calls[0];
    expect(pipeline[0].$match).toMatchObject({ userId: 'default', $nor: expect.any(Array), $text: { $search: 'smoke test' } });
    expect(pipeline.at(-1).$facet).toMatchObject({ counts: [{ $count: 'total' }],
      results: [{ $skip: 2 }, { $limit: 2 }, { $project: expect.any(Object) }] });
    expect(pipeline.slice(1).filter(stage => stage.$match?.$text)).toEqual([]);
  });

  it('logs search failures without the query text', async () => {
    logger.error.mockClear();
    Conversation.aggregate.mockRejectedValue(new Error('mongo down'));

    await expect(searchConversations({ userId: 'default', query: 'private words' }))
      .rejects.toThrow('mongo down');

    expect(logger.error).toHaveBeenCalledWith('Conversation search failed', {
      error: 'mongo down',
      userId: 'default',
      queryLength: 13
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('private words');
  });
});
