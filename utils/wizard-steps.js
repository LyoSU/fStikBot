// Where people stop in the /new and copy wizard: each step is counted once
// per run, so going back or a refused address doesn't count a step twice.
// Stored as `new_step_<step>` / `copy_step_<step>` (utils/metrics.js), shown
// in /admin → Product metrics → /new by step.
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

// The admin's report, in the order people meet the steps.
const REPORT = [
  ['started', 'started'],
  ['type_asked', 'asked the type'],
  ['type_chosen', 'chose the type'],
  ['pay_asked', 'asked to pay'],
  ['paid', 'agreed to pay'],
  ['title_asked', 'asked the title'],
  ['link_asked', 'wants an own link'],
  ['link_sent', 'sent the link'],
  ['title_chosen', 'gave the title'],
  ['created', 'pack created'],
  null,
  ['name_refused', 'link refused'],
  ['failed', 'creating failed'],
  ...['cancel', 'left'].flatMap((how) => ['type', 'pay', 'title', 'link'].map((step) =>
    [`${how}_${step}`, how === 'cancel' ? `cancelled at ${step}` : `moved on at ${step}`]))
]

const isStep = (name) => /^(new|copy)_step_/.test(name)

/**
 * Lines of the report for one wizard ('new' or 'copy'); [] when no run was
 * counted yet.
 * @param {string} kind
 * @param {Object<string, number>} total
 * @param {Object<string, number>} today
 */
function stepLines (kind, total, today) {
  const started = total[`${kind}_step_started`]
  if (!started) return []
  return REPORT.flatMap((row) => {
    if (!row) return ['']
    const name = `${kind}_step_${row[0]}`
    if (!total[name]) return []
    return [`${row[1]}: <b>${Math.round((total[name] / started) * 100)}%</b> — ${total[name]} <i>(today ${today[name] || 0})</i>`]
  })
}

module.exports = { countStep, startSteps, countExit, stepLines, isStep }
