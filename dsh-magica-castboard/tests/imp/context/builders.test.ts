/**
 * Unit tests for the context builders: structure, escaping, budget truncation, fixed order.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  EXTENSION_MAX,
  PERSONA_MAX,
  buildPersonaXml,
  channelXml,
  type PersonaContextInput,
} from '../../../src/host/imp/context/persona-context.ts'
import { buildProtocolXml } from '../../../src/host/imp/context/protocol-context.ts'
import { charLength, charLength as len, escapeXml, escapeXmlAttr, renderNode, truncateText } from '../../../src/host/imp/context/xml.ts'

function personaInput(overrides: Partial<PersonaContextInput> = {}): PersonaContextInput {
  return {
    label: 'qq',
    appName: 'Knowledge Butler',
    templateName: 'qq-butler',
    bot: 'bot-1',
    owner: 'r1',
    cwd: 'C:\\…\\partner\\app-1',
    personaText: 'You are Knowledge Butler. Keep replies short.',
    characterText: '## Habits\n- State the conclusion first',
    disciplineRules: ['Never delete files under the user home', 'Ask before deleting'],
    disciplinePath: 'persona\\discipline.md',
    indexPath: 'index.md',
    indexSummary: 'Index of all memory; read it first when unsure.',
    personaDocs: [
      { path: 'goals.md', description: 'Goals: active / recently completed / stalled / abandoned' },
      { path: 'places.md', description: 'Places: workspaces, machines, groups' },
    ],
    memoryDocs: [
      { path: 'topics\\', description: 'Knowledge pages: conclusions, reasons, open questions' },
      { path: 'lessons.md', description: 'Methods: how to do this kind of work' },
    ],
    skills: [{ name: 'web-search', description: 'open the link with playwright and read it' }],
    channels: [],
    blocks: [],
    ...overrides,
  }
}

describe('xml helpers', () => {
  it('escapes text and attributes', () => {
    assert.equal(escapeXml('a<b>&c'), 'a&lt;b&gt;&amp;c')
    assert.equal(escapeXmlAttr('a"b'), 'a&quot;b')
  })

  it('counts and truncates by code point', () => {
    assert.equal(charLength('中文'), 2)
    assert.equal(charLength('🙂'), 1)
    assert.deepEqual(truncateText('中文abc', 2), { text: '中文', truncated: true })
    assert.deepEqual(truncateText('abc', 5), { text: 'abc', truncated: false })
  })

  it('renders lines, text and children', () => {
    assert.equal(renderNode({ tag: 'rules', lines: ['a<b', 'c'] }), '<rules>\n- a&lt;b\n- c\n</rules>')
    assert.equal(renderNode({ tag: 'note', text: 'x' }), '<note>x</note>')
    assert.equal(renderNode({ tag: 'r', children: [{ tag: 'n', text: 'y' }] }), '<r>\n<n>y</n>\n</r>')
  })

  it('rejects bad tags and deep nesting', () => {
    assert.throws(() => renderNode({ tag: 'Bad Tag', text: 'x' }))
    assert.throws(() => renderNode({ tag: 'a', children: [{ tag: 'b', children: [{ tag: 'c', children: [{ tag: 'd' }] }] }] }))
  })
})

describe('buildPersonaXml', () => {
  it('names the root element after the template label', () => {
    // §6.3 / §4.8: the root element is `imp_<label>_persona`, not a fixed `imp_persona`.
    assert.match(buildPersonaXml(personaInput()), /^<imp_qq_persona(?:\s|>)/)
    assert.match(buildPersonaXml(personaInput({ label: 'lark' })), /^<imp_lark_persona(?:\s|>)/)
  })

  it('renders sections in fixed order', () => {
    const xml = buildPersonaXml(personaInput())
    const order = ['<imp_qq_persona ', '<assistant ', '<persona>', '<character>', '<discipline ', '<libraries>', '</imp_qq_persona>']
    const positions = order.map(token => xml.indexOf(token))
    assert.deepEqual([...positions].sort((a, b) => a - b), positions)
  })

  it('wraps character text on its own lines', () => {
    const xml = buildPersonaXml(personaInput())
    assert.ok(xml.includes('<character>\n## Habits\n- State the conclusion first\n</character>'))
  })

  it('keeps the only absolute path on <assistant>', () => {
    const xml = buildPersonaXml(personaInput())
    assert.ok(xml.includes('cwd="C:\\…\\partner\\app-1"'))
    assert.equal(xml.split('C:\\…\\partner\\app-1').length - 1, 1)
  })

  it('escapes dynamic text', () => {
    const xml = buildPersonaXml(personaInput({ appName: 'A & B <c>' }))
    assert.ok(xml.includes('name="A &amp; B &lt;c&gt;"'))
  })

  it('truncates persona text with the marker', () => {
    const xml = buildPersonaXml(personaInput({ personaText: 'x'.repeat(PERSONA_MAX + 10) }))
    assert.ok(xml.includes('truncated="true"'))
    assert.ok(!xml.includes('x'.repeat(PERSONA_MAX + 1)))
  })

  it('caps the extension area and marks the last kept block', () => {
    const longEntries = Array.from({ length: 8 }, (_, index) => ({
      name: `entry-${String(index)}`,
      description: 'x'.repeat(40),
    }))
    const xml = buildPersonaXml(personaInput({
      channels: [
        { name: 'docs', path: 'docs\\', hint: 'look here', entries: longEntries },
        { name: 'tickets', path: 'tickets\\', hint: 'look here', entries: longEntries },
      ],
    }))
    assert.ok(xml.includes('<channel name="docs"'))
    assert.ok(len(xml.slice(xml.indexOf('<channel'))) <= EXTENSION_MAX + 200)
  })

  it('renders a channel block with hint and entries', () => {
    const xml = channelXml({ name: 'docs', path: 'docs\\', hint: 'look here', entries: [{ name: 'a', description: 'b' }] })
    assert.equal(xml, '<channel name="docs" path="docs\\" hint="look here">\n- a: b\n</channel>')
  })

  it('omits empty sections', () => {
    const xml = buildPersonaXml(personaInput({ personaText: undefined, characterText: undefined, skills: [], memoryDocs: [], personaDocs: [], disciplineRules: [] }))
    assert.ok(!xml.includes('<persona>'))
    assert.ok(!xml.includes('<character>'))
    assert.ok(!xml.includes('<skills'))
  })
})

describe('buildProtocolXml', () => {
  const input = {
    label: 'qq',
    trackId: 'track-1',
    mainIssueId: 'issue-1',
    issuesPath: 'issues.json',
    disciplinePath: 'persona\\discipline.md',
  }

  it('renders the nine sections with the label in the root tag', () => {
    const xml = buildProtocolXml(input)
    assert.ok(xml.startsWith('<imp_qq_protocol '))
    assert.ok(xml.endsWith('</imp_qq_protocol>'))
    for (const tag of ['<incoming', '<conclusion', '<before_work>', '<issues ', '<permission>', '<remember>', '<dispatch ', '<relay>', '<safety ']) {
      assert.ok(xml.includes(tag), `missing ${tag}`)
    }
  })

  it('puts extra nodes before safety', () => {
    const xml = buildProtocolXml({ ...input, extraBlocks: [{ tag: 'docs_rules', lines: ['x'] }] })
    assert.ok(xml.indexOf('</relay>') < xml.indexOf('<docs_rules>'))
    assert.ok(xml.indexOf('<docs_rules>') < xml.indexOf('<safety '))
  })

  it('forbids answering the user with castboard_comment', () => {
    // In practice an assistant used castboard_comment to reply to the user: comments only land on the issue, so the user never sees them.
    const xml = buildProtocolXml(input)
    assert.match(xml, /<never tool="castboard_comment">/)
    assert.match(xml, /imp_response only/)
    // Position: must be inside <conclusion>, right next to "how to hand words to the user".
    assert.ok(xml.indexOf('<conclusion ') < xml.indexOf('<never tool="castboard_comment">'))
    assert.ok(xml.indexOf('<never tool="castboard_comment">') < xml.indexOf('</conclusion>'))
  })

  it('escapes the track id', () => {
    const xml = buildProtocolXml({ ...input, trackId: 'a"b' })
    assert.ok(xml.includes('track_id="a&quot;b"'))
  })

  it('rejects an invalid label', () => {
    assert.throws(() => buildProtocolXml({ ...input, label: 'Q Q' }))
  })
})
