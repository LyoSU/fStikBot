// Where people stop in the /new and copy wizard: each step is counted once
// per run, so going back or a refused address doesn't count a step twice.
// Stored as `new_step_<step>` / `copy_step_<step>` (utils/metrics.js), shown
// in /admin → Product metrics → /new steps.
//
// Only runs that began with a question are counted (startSteps): not a pack
// made by one tap or for the first file, nor an inline pack.
const metrics = require('./metrics')

// The step a scene asks about.
const STEP_OF_SCENE = {
  newPack: 'type',
  newPackCopyPay: 'pay',
  newPackTitle: 'title',
  newPackName: 'link'
}

/**
 * @param {{ newPack?: Object, copyPack?: Object }} [wizard] session.scene
 * @param {string} step
 */
function countStep (wizard, step) {
  const counted = wizard?.newPack?.steps
  if (!counted || counted[step]) return
  counted[step] = true
  metrics.track(`${wizard.copyPack ? 'copy' : 'new'}_step_${step}`)
}

function startSteps (wizard) {
  if (wizard.newPack.inline) return
  wizard.newPack.steps = {}
  countStep(wizard, 'started')
}

// The wizard was left at a question: `how` is 'cancel' (the button) or 'left'
// (a command or a button of another message).
function countExit (ctx, how) {
  const step = STEP_OF_SCENE[ctx.scene?.current?.id]
  if (step) countStep(ctx.session.scene, `${how}_${step}`)
}

module.exports = { countStep, startSteps, countExit }
