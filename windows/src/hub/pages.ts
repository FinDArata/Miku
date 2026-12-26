// The Flow pages of the Miku window, by id (shell.ts draws the Notch ones
// from the island's settings).

import type { FlowPageRenderer, PageId } from "./shell";
import { wardrobePage } from "./pages/wardrobe";
import { dictationPage } from "./pages/dictation";
import { notesPage } from "./pages/notes";
import { rememberPage } from "./pages/remember";
import { routinesPage } from "./pages/routines";
import { wordsPage } from "./pages/words";
import { stylesPage } from "./pages/styles";
import { insightsBlock } from "./pages/insights";
import { voicePage } from "./pages/voice";
import { mailPage } from "./pages/mail";

export const FLOW_PAGE_RENDERERS: Partial<Record<PageId, FlowPageRenderer>> = {
  wardrobe: wardrobePage,
  dictation: dictationPage,
  notes: notesPage,
  remember: rememberPage,
  routines: routinesPage,
  words: wordsPage,
  styles: stylesPage,
  insights: (page) => insightsBlock(page),
  voice: voicePage,
  mail: mailPage,
};
