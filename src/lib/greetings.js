/**
 * Dynamic, persona-aware, and persistent greetings for the Executive Assistant.
 * Messages stay stable for the entire day (midnight to midnight).
 */

const CONTENT = {
  professional: {
    briefing: [
      "Systems check complete. All client objectives are synchronized.",
      "Today's logistics are optimized. Ready for deployment.",
      "The spreadsheet of your life is balanced. Let's execute.",
      "Strategic overview: Zero friction detected in the upcoming operations.",
      "Objective-based planning engaged. Awaiting your first deployment."
    ]
  },
  coach: {
    briefing: [
      "Georgetown isn't ready for your level of awesome today! Let's shine.",
      "Breathe in the confidence, breathe out the chaos. You're a rockstar!",
      "You're not just organizing spaces, you're building a legacy! Go get 'em.",
      "Every system you create is a step toward their peace. Your energy is magnetic today!",
      "Look at that smile! Today is going to be your most impactful one yet."
    ]
  },
  casual: {
    briefing: [
      "Sup, {name}! Let's do the thing. Coffee first, then world domination.",
      "Alright, let's get this bread. Or at least get this organizing done.",
      "Nice outfit, {name}. Ready to make some spaces look actually logical?",
      "The junk drawers are gossiping about you. Go show them who's boss.",
      "I checked the weather: 100% chance of you being a complete badass."
    ]
  }
};

function getDeterministicRandom(seed, max) {
  let hash = 0;
  for (let i = 0; i < (seed || '').length; i++) {
    hash = ((hash << 5) - hash) + seed.charCodeAt(i);
    hash |= 0; 
  }
  return Math.abs(hash) % max;
}

/** The persona's line for today. The same all day, without needing storage. */
export function getDailyBriefing(persona = 'professional') {
  const p = CONTENT[persona] ? persona : 'professional';
  const lines = CONTENT[p].briefing;
  return lines[getDeterministicRandom(`${new Date().toDateString()}-${p}-briefing`, lines.length)];
}
