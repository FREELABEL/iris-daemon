'use strict'
/**
 * #196665: Instagram comments are read from the data Instagram's pages load. FIXTURES ARE TYPED
 * from the shapes seen on 2026-12-15 (profile grid counts; comments_media.comments_connection
 * edges on a post page), not recorded: no real person's comment is committed.
 */
const test = require('node:test')
const assert = require('node:assert')
const { postsFrom, commentsFrom } = require('../som/helpers/ig-comments')

const post = (comments) => ({
  require: [['x', { __bbox: { result: { data: {
    xdt_api__v1__media__shortcode__web_info: { items: [{
      code: 'ABC123', comment_count: 3, taken_at: 1796000000, owner: { username: 'ouraccount' },
      // a caption has the same shape as a comment; it must never be read as one
      caption: { pk: 'cap1', text: 'our caption', created_at: 1796000000, user: { username: 'ouraccount' } },
    }] },
    comments_media: { comments_connection: { edges: comments.map((c) => ({ node: c })) } },
  } } } }]],
})

test('comments are the nodes under a comment key, minus ours, oldest first, each once', () => {
  const payload = post([
    { pk: '2', text: 'how much is it?', created_at: 1796000200, user: { username: 'a_fan' } },
    { pk: '1', text: 'first!', created_at: 1796000100, user: { username: 'early_bird' } },
    { pk: '3', text: 'thanks!', created_at: 1796000300, user: { username: 'OurAccount' } },
  ])
  const got = commentsFrom([payload, payload], '@ouraccount')
  assert.deepStrictEqual(got.map((c) => c.handle), ['early_bird', 'a_fan'])
  assert.strictEqual(got[1].text, 'how much is it?')
  assert.ok(!got.some((c) => c.id === 'cap1'), 'the caption was read as a comment')
})

test('a comment with no author or no time is not invented into a message', () => {
  const got = commentsFrom([post([{ pk: '9', text: 'x', user: { username: 'u' } }, { pk: '8', text: 'y', created_at: 5 }])], 'me')
  assert.deepStrictEqual(got, [])
})

test('the profile grid gives each post its comment count and time', () => {
  const grid = { data: { user: { edge_owner_to_timeline_media: { edges: [
    { node: { code: 'AAA', comment_count: 0, taken_at: 1, owner: { username: 'me' } } },
    { node: { code: 'BBB', comment_count: 4, taken_at: 2, owner: { username: 'me' } } },
  ] } } } }
  const again = { items: [{ code: 'BBB', comment_count: 2, taken_at: 2 }] }
  const posts = postsFrom([grid, again])
  assert.strictEqual(posts.AAA.comments, 0)
  assert.strictEqual(posts.BBB.comments, 4, 'a second, smaller count replaced the larger one')
  assert.strictEqual(posts.BBB.owner, 'me')
})
