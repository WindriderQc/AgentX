from app.tts.pocket_identifiers import pronounce_codes


def test_french_code_labels_and_standalone_codes():
    assert pronounce_codes("B2.7.", "fr-CA") == "bé deux point sept."
    assert pronounce_codes("Voici le code : B2.7.", "fr") == "Voici le code : bé deux point sept."
    assert pronounce_codes("Code: B2.7", "fr") == "Code: bé deux point sept"
    assert pronounce_codes("Code C0.3, référence A4.1.", "fr") == (
        "Code cé zéro point trois, référence a quatre point un."
    )


def test_other_languages_versions_urls_and_larger_identifiers_are_preserved():
    source = "Le code est B2.7."
    assert pronounce_codes(source, "en") == source
    for text in ("A12.", "La vitamine B12.", "La version B2.7.", "V2.7", "code V2.7.", "code v2.7.",
                 "https://example.test/code/B2.7", "https://example.test/code:B2.7",
                 "code B2.7.example", "code : B2.7:8080",
                 "code B2.7/fiche", "code B2.7@exemple.fr", "code B12.7", "code B2.07",
                 "code B2.7.0", "Le fichier B2.7 est ouvert.", "code A12B2.7", "code A012", "code A05.", "code A12.0", "code A12:8080",
                 "code A12@exemple.fr", "code A123", "code v12", "code V12", "la version A12",
                 "https://example.test/code:A12", "Il rencontre A12 demain."):
        assert pronounce_codes(text, "fr") == text


def test_only_labelled_short_numbers_are_pronounced_in_french():
    source = "Le code est A12."
    assert pronounce_codes(source, "fr") == "Le code est A douze."
    assert pronounce_codes(source, "en") == source
    for value, spoken in [(0, "zéro"), (9, "neuf"), (19, "dix-neuf"), (20, "vingt"), (21, "vingt et un"),
                          (69, "soixante-neuf"), (70, "soixante-dix"), (71, "soixante et onze"),
                          (80, "quatre-vingts"), (81, "quatre-vingt-un"), (99, "quatre-vingt-dix-neuf")]:
        assert pronounce_codes(f"Code : B{value}.", "fr-CA") == f"Code : Bé {spoken}."
