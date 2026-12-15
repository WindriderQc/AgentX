'use strict';

const { weatherKind } = require('./family-ambient');
const { numberAt } = require('./math-scene');
const { speechText } = require('../../public/js/voice/speech-language');

const englishConditions = { clear: 'Clear skies', cloud: 'Cloudy skies', rain: 'Rain', snow: 'Snow', storm: 'Stormy conditions', fog: 'Low visibility' };

function spokenMeasurement(value, language) {
  const number = Math.abs(value).toLocaleString(language === 'en' ? 'en-CA' : 'fr-CA',
    { useGrouping: false, maximumSignificantDigits: 17 });
  return value < 0 ? (language === 'en' ? 'minus ' : 'moins ') + number : number;
}

function windSpeech(speed, language) {
  const wind = spokenMeasurement(speed, language);
  const en = language === 'en', singular = new Intl.PluralRules(language).select(Math.abs(speed)) === 'one';
  const unit = en ? (singular ? 'kilometre' : 'kilometres') : (singular ? 'kilomètre' : 'kilomètres');
  return en ? 'The wind speed is ' + wind + ' ' + unit + ' per hour' : 'Le vent souffle à ' + wind + ' ' + unit + ' à l’heure';
}

function observationSpeech(weather, language) {
  const en = language === 'en';
  const temperature = spokenMeasurement(weather.temperatureC, language);
  const singular = new Intl.PluralRules(language).select(Math.abs(weather.temperatureC)) === 'one';
  const degrees = en ? (singular ? 'degree Celsius' : 'degrees Celsius') : (singular ? 'degré Celsius' : 'degrés Celsius');
  const condition = speechText(weather.condition).trim().replace(/[.!?]+$/, '');
  const sky = en ? englishConditions[weatherKind({ condition })] || (condition && 'The station reports “' + condition + '”') : condition;
  const sentences = [(en ? 'It is ' : 'Il fait ') + temperature + ' ' + degrees, sky].filter(Boolean);
  if (Number.isFinite(weather.windKmh)) sentences.push(windSpeech(weather.windKmh, language));
  return sentences.join('. ') + '.';
}

// Keep a spoken measurement only when its signed value and adjacent unit agree
// with the observation. Unrelated numbers and uncertain wording use the source.
function speaksMeasurement(text, weather) {
  const words = speechText(text).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/([−-])(?=\s*\d)/g, ' minus ').replace(/(\d),(?=\d)/g, '$1.')
    .match(/\d+(?:\.\d+)?|[a-z]+|°/g) || [];
  const wind = Number.isFinite(weather.windKmh);
  const value = wind ? weather.windKmh : weather.temperatureC;
  for (let i = 0; i < words.length; i++) {
    const token = words[i], sign = ['minus', 'moins', 'negative'].includes(words[i - 1]) ? -1 : 1;
    const number = /^\d/.test(token) ? { value: Number(token), next: i + 1 } : numberAt(words, i);
    if (!number) continue;
    const preceding = words[i - 1];
    i = number.next - 1;
    if (sign * number.value !== value || ['point', 'virgule'].includes(preceding)) continue;
    const [unit, qualifier] = words.slice(number.next, number.next + 2);
    const unitMatches = wind
      ? unit === 'km' && qualifier === 'h' || /^kilomet(?:er|re)s?$/.test(unit) && ['par', 'a', 'per', 'an'].includes(qualifier)
      : ['°', 'degre', 'degres', 'degree', 'degrees', 'celsius'].includes(unit) && !['f', 'fahrenheit'].includes(qualifier);
    if (unitMatches) return true;
  }
  return false;
}

// A prepared bulletin is optional context for the principal. Keep qualitative
// answers unless they disclaim the available reading or give a conflicting unit.
function needsPreparedRepair(text) {
  const words = speechText(text).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[’']/g, ' ').replace(/\s+/g, ' ').trim();
  return !words || /°|\b(?:degres?|degrees?|celsius|fahrenheit|km|kilometres?|kilometers?)\b/.test(words)
    || /\b(?:indisponibles?|inaccessibles?|impossible|pas acces|je (?:ne |n )?(?:peux pas|sais pas|ai pas))\b/.test(words)
    || /\b(?:unavailable|unable|cannot|can t|don t (?:know|have)|no access|not available)\b/.test(words);
}

function projectionFor(weather, language) {
  if (!weather) return null;
  return text => {
    if (speaksMeasurement(text, weather) || (weather.prepared && !needsPreparedRepair(text))) return text;
    return observationSpeech(weather, language);
  };
}

function busyReply(prepared, coveredWeather, language) {
  if (prepared && Object.hasOwn(prepared, 'windKmh')) {
    if (Number.isFinite(prepared.windKmh) && prepared.windKmh >= 0) return windSpeech(prepared.windKmh, language) + '.';
    return language === 'en' ? 'I cannot confirm the current local wind speed.' : 'Je ne peux pas confirmer la vitesse du vent pour le moment.';
  }
  const weather = prepared?.observation || coveredWeather;
  if (weather) return observationSpeech(weather, language);
  if (!prepared) return null;
  return language === 'en' ? 'I cannot confirm the current local weather right now.'
    : 'Je ne peux pas confirmer la météo locale pour le moment.';
}

module.exports = { projectionFor, busyReply };
