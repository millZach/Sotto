import { describe, expect, it } from 'vitest'

import { questionsIn } from '../../../src/renderer/src/agents/liftedQuestions'

describe('questions a reply asked on the way', () => {
  it('finds a question in the middle of a paragraph, bold or not', () => {
    const reply = 'One thing I need from you. ADR-0078 keeps Usage history on the computer that recorded it. **Should Overview follow ADR-0078, or show every computer?** I will keep going on the layout while you decide.'
    expect(questionsIn(reply)).toEqual(['Should Overview follow ADR-0078, or show every computer?'])
  })

  it('keeps each question once and in the order it was written', () => {
    const reply = ['Two things before I go on:', '', '1. Should the rings be per provider?', '- [ ] Do you want the Read again link kept?', '', 'Should the rings be per provider?'].join('\n')
    expect(questionsIn(reply)).toEqual(['Should the rings be per provider?', 'Do you want the Read again link kept?'])
  })

  it('reads links as their words and keeps code between backticks', () => {
    expect(questionsIn('Should I rename `usageRows` as [the plan](https://example.com/plan?x=1) says?'))
      .toEqual(['Should I rename `usageRows` as the plan says?'])
  })

  it('does not end a sentence at a question in an aside the sentence goes on from', () => {
    expect(questionsIn('I could do it (should I use the old one?) and move on now.')).toEqual([])
    expect(questionsIn('He said "is it fine?" and then left the room.')).toEqual([])
    expect(questionsIn('Use [which one?] and continue the work.')).toEqual([])
    expect(questionsIn('The old one is gone. (Should I bring it back?) The new one works.')).toEqual(['(Should I bring it back?)'])
  })

  it('leaves code, headings, tables and quotes alone', () => {
    const reply = [
      '## Why does Overview have no history?',
      '> Can you fix the Usage tab?',
      '| Is it fixed? | yes |',
      '```ts',
      'const ok = ready ? "Is it ready?" : null',
      '```',
      'The fix uses `a ?? b` where the old code read `a ? a : b`.',
      '~~~',
      'Should this fence be read?',
      '~~~',
    ].join('\n')
    expect(questionsIn(reply)).toEqual([])
  })

  it('reads a question wrapped over several lines as the one sentence the transcript draws', () => {
    expect(questionsIn('Would you like me to\ncontinue?')).toEqual(['Would you like me to continue?'])
    expect(questionsIn('Should I keep this change\nor revert it?')).toEqual(['Should I keep this change or revert it?'])
  })

  it('leaves the blocks Markdown makes of other line shapes alone', () => {
    const reply = [
      'Done with the parser.',
      '',
      '    const answer = ready ? "Should I ship it now?" : null',
      '',
      'Should the setext heading be lifted?',
      '-------------------------------------',
      '',
      '> You asked whether this',
      'should be lifted at all?',
      '',
      'Question | Lifted?',
      '--- | ---',
      'Is a table row a question? | no',
    ].join('\n')
    expect(questionsIn(reply)).toEqual([])
  })

  it('takes a question mark inside inline code as the code’s', () => {
    expect(questionsIn('The prompt reads `Should I continue?`')).toEqual([])
    expect(questionsIn('The prompt is `Should I continue?` and nothing else.')).toEqual([])
  })

  it('does not end a sentence at an abbreviation', () => {
    expect(questionsIn('Should I keep the old names, e.g. Room left, or use the new ones?'))
      .toEqual(['Should I keep the old names, e.g. Room left, or use the new ones?'])
  })

  it('passes over asides too short to be a question for the user', () => {
    expect(questionsIn('Why? Because the alias and the model differ. Ready to merge?')).toEqual(['Ready to merge?'])
  })

  it('shortens a very long question', () => {
    const long = `Should I ${'really '.repeat(80)}do it?`
    const [quoted] = questionsIn(long)
    expect(quoted).toHaveLength(400)
    expect(quoted!.endsWith('…')).toBe(true)
  })

  it('decodes CommonMark HTML question-mark entities and skips URL query strings and TypeScript optional syntax', () => {
    expect(questionsIn('Should we ship this today&quest;')).toEqual(['Should we ship this today?'])
    expect(questionsIn('Should we ship this today&#63;')).toEqual(['Should we ship this today?'])
    expect(questionsIn('Should we ship this today&#x3f;')).toEqual(['Should we ship this today?'])
    expect(questionsIn('Should we ship this today&#X003F;')).toEqual(['Should we ship this today?'])
    expect(questionsIn('Should we ship this today&QUEST;')).toEqual([])
    expect(questionsIn('Checked https://example.test/runs?page=1&sort=desc and fixed record?.id and arg?: string.')).toEqual([])
  })

  it('keeps questions followed by inline HTML comments or inside image alt text, and preserves CODE_MARK stripping', () => {
    expect(questionsIn('Should we merge this now?<!-- trailing note -->')).toEqual(['Should we merge this now?'])
    expect(questionsIn('![Should we keep this diagram?](https://example.test/a.png)')).toEqual(['Should we keep this diagram?'])
    expect(questionsIn('Should we strip \uE0000\uE000 markers?')).toEqual(['Should we strip  markers?'])
  })
})
