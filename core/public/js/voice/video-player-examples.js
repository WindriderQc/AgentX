/* Player examples shared by the voice guide and Core transcription hints.
   Choosing a video and returning to the list are separate navigation tasks. */
(function (root) {
  'use strict';
  const examples = {
    fr: [
      ['Lecture', ['Pause', 'Continue']],
      ['Son de la vidéo', ['Monte le son', 'Baisse le son', 'Coupe le son', 'Remets le son']],
      ['Se déplacer', ['Recule de 30 secondes', 'Avance de 10 secondes']]
    ],
    en: [
      ['Playback', ['Pause', 'Resume']],
      ['Video volume', ['Volume up', 'Volume down', 'Mute the video', 'Unmute the video']],
      ['Change position', ['Go back 30 seconds', 'Skip forward 10 seconds']]
    ]
  };
  if (typeof module === 'object' && module.exports) module.exports = examples;
  else root.AgentXVideoPlayerExamples = examples;
})(typeof window === 'undefined' ? globalThis : window);
