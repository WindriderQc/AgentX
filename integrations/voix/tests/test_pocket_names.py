import pytest

from app.tts.pocket_names import pronounce_names
from app.tts.pocket_phrasing import speech_phrases


@pytest.mark.parametrize(("source", "spoken"), [
    ("Je passe par Hermes.", "Je passe par Hermès."),
    ("Hermes, c'est prêt ?", "Hermès, c'est prêt ?"),
    ("« Hermes » répond : HERMES et hermes.", "« Hermès » répond : Hermès et Hermès."),
    ("L'agent d'Hermes attend", "L'agent d'Hermès attend"),
    ("Hermes: trois tâches.", "Hermès: trois tâches."),
])
def test_french_prose_uses_the_french_name(source, spoken):
    assert pronounce_names(source, "fr") == spoken
    assert pronounce_names(source, "fr-CA") == spoken
    assert pronounce_names(source, "fr_CA") == spoken


def test_other_languages_keep_the_written_name():
    for language in ("en", "en-US", "", None):
        assert pronounce_names("Hermes is ready.", language) == "Hermes is ready."


@pytest.mark.parametrize("text", [
    "Je passe par Hermès.", "hermes-nestor-api", "nestor-hermes", "hermes_profile", "https://hermes.example/run",
    "https://example.test/hermes/run", "/srv/hermes", "hermes/config", "hermes.json", "hermes:8642",
    "aide@hermes.example", "hermes@example.test", "Hermesson", "#hermes",
])
def test_identifiers_and_other_words_are_preserved(text):
    assert pronounce_names(text, "fr") == text


def test_the_voice_worker_receives_the_spoken_name_only_in_french():
    assert speech_phrases("Hermes a fini.", "fr-fr") == ["Hermès a fini."]
    assert speech_phrases("Hermes is done.", "en-us") == ["Hermes is done."]
