#!/usr/bin/env node
'use strict'
// Leads → LinkedIn connection-invite drafts for the review screen (#196091). Sends nothing.
//
//   node som/linkedin-connect-drafts.js leads.json [--template note.txt] [--industry "law"] [--limit 300] > drafts.json
//   python3 ~/pages/som-review/build.py drafts.json linkedin "LinkedIn invites <date>" > review.html
//
// leads.json: a JSON list of leads ({id, name|nickname, contact_info.linkedin | linkedin_url | profileUrl,
// title, company, industry}), e.g. from `iris leads list --board <id> --json`. The default note is the
// approved L1 script (Atlas #196087). Leads that cannot be drafted are listed on stderr with why.

const fs = require('fs')
const lc = require('./helpers/linkedin-connect')

function arg (name) {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : undefined
}

function main () {
  const file = process.argv[2]
  if (!file || file.startsWith('--')) {
    console.error('usage: linkedin-connect-drafts.js leads.json [--template note.txt] [--industry "<segment>"] [--limit 300]')
    process.exit(2)
  }
  let leads = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (leads && !Array.isArray(leads) && Array.isArray(leads.data)) leads = leads.data
  const template = arg('template') ? fs.readFileSync(arg('template'), 'utf8').trim() : lc.DEFAULT_NOTE_TEMPLATE
  const industry = arg('industry')
  if (industry) leads = leads.map((l) => ({ ...l, industry: l.industry || industry }))
  const { drafts, skipped } = lc.buildDrafts(leads, { template, limit: lc.noteLimit(arg('limit')) })
  for (const s of skipped) console.error(`skip ${s.name}${s.leadId ? ` (#${s.leadId})` : ''}: ${s.reason}`)
  console.error(`${drafts.length} drafts, ${skipped.length} skipped. Nothing was sent.`)
  process.stdout.write(JSON.stringify(drafts, null, 1) + '\n')
}

main()
