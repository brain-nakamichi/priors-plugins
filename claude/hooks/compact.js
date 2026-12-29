#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const {readHookInput}=require('./bounded-input.js');
const checkpoint=require('./compact-checkpoint.js');
const { candidatePath, readProactiveCandidates, isPendingProactiveCandidate, isLowHoldOnly } = require('./proactive-candidates.js');

function legacyCandidateFilter(env, reconcilePending) {
  try {
    if (fs.statSync(candidatePath(env)).size > 2 * 1024 * 1024) return undefined;
    const byId = new Map(readProactiveCandidates(env).map(event => [event.candidate_id, event]));
    // Keep an unmatched entry only when its checkpoint was already sealed.
    return candidate => {
      const event = byId.get(candidate.id);
      const holdOnly = candidate.categories.length === 1 && candidate.categories[0] === 'hold-candidate';
      if (!event) return !reconcilePending;
      if (holdOnly && isLowHoldOnly(event)) return false;
      return !reconcilePending || isPendingProactiveCandidate(event);
    };
  } catch { return undefined; } // Keep unresolved metadata if reconciliation is unavailable.
}

function handle(input,env=process.env) {
  if (!input || input.agent_id || input.agent_type) return null;
  if(input.hook_event_name==='PreCompact') {
    checkpoint.preCompact('claude',input.session_id,env,legacyCandidateFilter(env,true)); return null;
  }
  if(input.hook_event_name==='SessionStart' && input.source==='compact') {
    const text=checkpoint.afterCompact('claude',input.session_id,env,legacyCandidateFilter(env,false));
    return text ? {hookSpecificOutput:{hookEventName:'SessionStart',additionalContext:text}} : null;
  }
  return null;
}
if(require.main===module)try{const r=readHookInput(0,false);if(r.ok){const output=handle(r.input);if(output)process.stdout.write(JSON.stringify(output)+'\n');}}catch{}
module.exports={handle};
