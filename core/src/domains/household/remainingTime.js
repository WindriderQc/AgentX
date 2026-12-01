'use strict';

function remainingTimeText(total, language) {
  const en = language === 'en';
  const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
  const hours = Math.floor(total / 3600), minutes = Math.floor(total % 3600 / 60), seconds = total % 60;
  const parts = [hours && plural(hours, en ? 'hour' : 'heure'), minutes && plural(minutes, 'minute'),
    (seconds || total === 0) && plural(seconds, en ? 'second' : 'seconde')].filter(Boolean);
  return (en ? 'Time left: ' : 'Il reste ') + parts.join(en ? ' and ' : ' et ') + '.';
}

module.exports = { remainingTimeText };
