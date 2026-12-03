import { CastboardClient } from 'file:///D:/project-code/llm/madoka/dsh-magica-teamwork/lib/index.js'

const issueId = process.argv[2]
const client = new CastboardClient()
const result = await client.issue.get(issueId)
if (!result.ok) {
  console.log('get failed:', result.code, result.reason)
  process.exit(1)
}
const issue = result.data
const pick = ['issueId', 'title', 'status', 'assignee', 'assigneeInstance', 'assigner', 'source', 'sourceInstance', 'urgency', 'permission', 'cwd', 'projectId', 'createdAt', 'updatedAt']
for (const key of pick) console.log(`${key}: ${JSON.stringify(issue[key])}`)
const comments = await client.castboardIssueComments(issueId)
console.log('comments:', comments.ok ? comments.data.length : `failed ${comments.code}`)
