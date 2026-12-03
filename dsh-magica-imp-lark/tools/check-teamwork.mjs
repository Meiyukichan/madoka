import { CastboardClient } from 'file:///D:/project-code/llm/madoka/dsh-magica-teamwork/lib/index.js'

const client = new CastboardClient()
console.log('accountId:', client.accountId ?? '(null)')
try {
  const result = await client.issue.list({})
  console.log('list ok:', result.ok)
  if (result.ok) console.log('issues:', result.data.items?.length ?? 'unknown')
  else console.log('error:', result.code, result.reason)
} catch (error) {
  console.log('threw:', error instanceof Error ? error.message : String(error))
}
