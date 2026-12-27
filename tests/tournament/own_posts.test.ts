/** What the bot finds again of its own posts after a restart. */
import { OwnPosts } from '../../src/tournament/service/own_posts';

const post = (id: string, content: string, createdTimestamp: number, author = 'bot') => ({
  id,
  content,
  createdTimestamp,
  author: { id: author },
});
/** A channel with these posts; `refusals` looks at its history fail first. */
function channelWith(posts: Array<ReturnType<typeof post>>, refusals = 0) {
  let looks = 0;
  const fetch = async (options: { limit?: number; message?: string }): Promise<unknown> => {
    if (options.message) return posts.find(({ id }) => id === options.message);
    if (looks++ < refusals) throw new Error('missing access');
    return new Map(posts.map((entry) => [entry.id, entry]));
  };
  return { posts, channel: { id: 'c', name: 'c', messages: { fetch } } as never };
}
const HOUR = 3_600_000;
const same = ({ content }: { content: string }): boolean => content === 'no weekly this week';

it('a post with the same words from before the time in question is another one', async () => {
  const { channel } = channelWith([post('1', 'no weekly this week', 10 * HOUR)]);
  const own = new OwnPosts(() => 'bot');
  expect(await own.find(channel, same, 20 * HOUR)).toBeNull();
  expect(await own.find(channel, same, 10 * HOUR)).toMatchObject({ id: '1' });
  // Discord's clock is a little behind.
  expect(await own.find(channel, same, 10 * HOUR + 10_000)).toMatchObject({ id: '1' });
});

it('does not post while Discord does not say what is there, but does not wait for ever', async () => {
  const { channel } = channelWith([post('1', 'no weekly this week', HOUR)], 1000);
  const own = new OwnPosts(() => 'bot');
  await expect(own.find(channel, same)).rejects.toThrow('missing access');
  await expect(own.find(channel, same)).rejects.toThrow('missing access');
  expect(await own.find(channel, same)).toBeNull();
});

it('looks once, except for what counts as the newest', async () => {
  const { posts, channel } = channelWith([post('1', 'no weekly this week', HOUR)]);
  const own = new OwnPosts(() => 'bot');
  expect(await own.find(channel, same)).toMatchObject({ id: '1' });
  posts.push(post('2', 'no weekly this week', 2 * HOUR), post('3', 'no weekly this week', 3 * HOUR, 'mallory'));
  expect(await own.find(channel, same)).toMatchObject({ id: '1' });
  expect(await own.newest(channel, same)).toMatchObject({ id: '2' });
});
