from app.tts.pocket_identifiers import pronounce_dotted_codes


def test_french_code_labels_and_standalone_codes():
    assert pronounce_dotted_codes("B2.7.", "fr-CA") == "bé deux point sept."
    assert pronounce_dotted_codes("Voici le code : B2.7.", "fr") == "Voici le code : bé deux point sept."
    assert pronounce_dotted_codes("Code: B2.7", "fr") == "Code: bé deux point sept"
    assert pronounce_dotted_codes("Code C0.3, référence A4.1.", "fr") == (
        "Code cé zéro point trois, référence a quatre point un."
    )


def test_other_languages_versions_urls_and_larger_identifiers_are_preserved():
    source = "Le code est B2.7."
    assert pronounce_dotted_codes(source, "en") == source
    for text in ("Le code est A12.", "La version B2.7.", "V2.7", "code V2.7.", "code v2.7.",
                 "https://example.test/code/B2.7", "https://example.test/code:B2.7",
                 "code B2.7.example", "code : B2.7:8080",
                 "code B2.7/fiche", "code B2.7@exemple.fr", "code B12.7", "code B2.07",
                 "code B2.7.0", "Le fichier B2.7 est ouvert.", "code A12B2.7"):
        assert pronounce_dotted_codes(text, "fr") == text
