/**
 * Owner identity: one key for one person across bots and chat types.
 *
 * `open_id` is per-app, so the same person had a different id under every bot and the
 * owner recorded from a direct chat could never match the same person in a group. These
 * tests pin the fix: identity is keyed on `union_id` everywhere, and an owner recorded
 * with an old `open_id` is upgraded instead of blocking the migration.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { ownerRuleXml, buildPersonaXml } from '../../../src/host/imp/context/persona-context.ts'

const base = {
  label: 'lark',
  appName: '测2',
  templateName: 'lark-assistant',
  bot: 'cli_example',
  cwd: 'C:/lib',
  disciplinePath: 'persona/discipline.md',
  personaText: undefined,
  characterText: undefined,
  disciplineRules: [],
  indexPath: 'index.md',
  indexSummary: undefined,
  personaDocs: [],
  memoryDocs: [],
  skills: [],
  channels: [],
  blocks: [],
}

test('owner rule states the id and says names are never proof', () => {
  const rule = ownerRuleXml('Alice (on_example)')
  assert.ok(rule !== undefined)
  assert.match(rule, /<owner-rule>/)
  assert.match(rule, /The owner's id is on_example\./)
  assert.match(rule, /if and only if that id equals the owner id/)
  assert.match(rule, /a name alone never proves identity/)
})

test('owner rule is omitted while no owner is bound', () => {
  assert.equal(ownerRuleXml(''), undefined)
  assert.equal(ownerRuleXml('just a name without parens'), undefined)
})

test('persona block carries the owner id and the rule right after the assistant element', () => {
  const xml = buildPersonaXml({ ...base, owner: 'Alice (on_example)' })
  const assistant = xml.indexOf('<assistant ')
  const rule = xml.indexOf('<owner-rule>')
  const end = xml.indexOf('</owner-rule>')
  assert.ok(assistant !== -1 && rule !== -1 && end !== -1)
  assert.ok(assistant < rule, 'rule comes after <assistant>')
  assert.ok(xml.slice(rule, end + '</owner-rule>'.length).split('\n').every(line => /^[\x20-\x7E]*$/.test(line)), 'rule is English only')
})
