/* Jokes for the Kids Room board, as data. A joke is [question, answer].
   `themes` maps a chore subject to the words that reveal it in a chore title;
   `jokes` holds them per age band and per theme.

   The jokes are French ones, built on a French word or expression (« la
   pêche », « raconter des salades », « mauvaise mine »). A pun translated
   from another language does not land: write a new one in French instead. */
(function (root) {
  'use strict';
  const themes = {
    plants: /plant|arros|water|fleur|flower|jardin|garden|cactus/i,
    dishes: /vaisselle|dish|assiette|plate|table|lave-vaisselle|dishwasher/i,
    room: /chambre|bedroom|room|\blit\b|\bbed\b|rang|tidy|jouet|toy|soulier|chaussure|shoe/i,
    pets: /chien|chat|\bdog\b|\bcat\b|animal|nourri|feed|litière|litter|poisson|fish/i,
    homework: /devoir|homework|lecture|\bread|\blire\b|leçon|lesson|école|school|math|révis/i,
    trash: /poubelle|trash|garbage|recycl|compost|ordure/i,
    teeth: /dent|teeth|tooth|bross|brush/i,
    laundry: /linge|laundry|lavage|vêtement|clothes|chaussette|sock|plier|fold/i
  };
  const jokes = {
    little: [
      ['Que fait une vache quand elle ferme les yeux ?', 'Du lait concentré !'],
      ['Quel fruit les poissons détestent-ils ?', 'La pêche !'],
      ['Pourquoi les canards sont-ils toujours à l’heure ?', 'Parce qu’ils sont dans l’étang !'],
      ['Que dit un escargot sur le dos d’une tortue ?', 'Youhou, ça décoiffe !'],
      ['Comment appelle-t-on un chat tombé dans un pot de peinture le jour de Noël ?', 'Un chat-peint de Noël !'],
      ['Que dit une noisette quand elle tombe dans l’eau ?', 'Au secours, je me noix !']
    ],
    school: [
      ['Que dit un zéro à un huit ?', 'Belle ceinture !'],
      ['Pourquoi les plongeurs plongent-ils toujours en arrière ?', 'Parce que sinon, ils tombent dans le bateau !'],
      ['Quel est le comble pour un électricien ?', 'Ne pas être au courant !'],
      ['Quel est l’animal le plus heureux ?', 'Le hibou, parce que sa femme est chouette !'],
      ['Quel est le sport le plus fruité ?', 'La boxe : on se prend des pêches dans la poire et on tombe dans les pommes !'],
      ['Pourquoi les poissons vivent-ils dans l’eau salée ?', 'Parce que dans l’eau poivrée, ils éternuent !']
    ],
    teen: [
      ['Que fait un geek quand il a peur ?', 'Il URL !'],
      ['Que dit un wifi à un autre wifi ?', 'On se capte plus tard !'],
      ['Quel est le comble pour un astronaute ?', 'Être dans la lune.'],
      ['Quel est le comble pour un joueur de quilles ?', 'Perdre la boule !'],
      ['Pourquoi le livre de maths est-il triste ?', 'Il a trop de problèmes.']
    ],
    plants: [
      ['Quel est le comble pour un jardinier ?', 'Raconter des salades !'],
      ['Quel est le comble pour une fleur ?', 'Perdre les pétales !'],
      ['Pourquoi les plantes détestent-elles les maths ?', 'À cause des racines carrées !']
    ],
    dishes: [
      ['Que dit une tasse devant l’ascenseur ?', 'Je veux mon thé !'],
      ['Pourquoi la fourchette est-elle restée au lit ?', 'Elle n’était pas dans son assiette !'],
      ['Quel est le comble pour un cuisinier ?', 'En avoir ras le bol !']
    ],
    room: [
      ['Quel est le comble pour un oreiller ?', 'Se faire taper dessus alors qu’il n’a rien fait !'],
      ['Que dit un soulier à l’autre soulier ?', 'Toi et moi, on fait la paire !'],
      ['Que dit la couverture au lit ?', 'Ne t’inquiète pas, je te couvre !']
    ],
    pets: [
      ['Que dit un chien qui trouve un os ?', 'Quelle belle os-casion !'],
      ['Pourquoi le chat adore-t-il l’ordinateur ?', 'À cause de la souris !']
    ],
    homework: [
      ['Pourquoi le crayon est-il allé chez le médecin ?', 'Parce qu’il avait mauvaise mine !'],
      ['Pourquoi les livres n’ont-ils jamais froid ?', 'Parce qu’ils ont une couverture !'],
      ['Quel est le comble pour un dictionnaire ?', 'Ne pas avoir le dernier mot !']
    ],
    trash: [
      ['Que dit une poubelle à une autre poubelle ?', 'Tu as l’air vidée aujourd’hui !'],
      ['Quel est le comble pour un camion de recyclage ?', 'Ressortir toujours les mêmes blagues !']
    ],
    teeth: [
      ['Que dit la brosse à dents au dentifrice ?', 'Presse-toi, on va être en retard !'],
      ['Quel est le comble pour un dentiste ?', 'Avoir une dent contre quelqu’un !']
    ],
    laundry: [
      ['Pourquoi les chaussettes voyagent-elles toujours à deux ?', 'Parce que seules, elles se perdent dans la sécheuse !'],
      ['Pourquoi le linge sale ne sort-il jamais de la maison ?', 'Parce qu’il se lave en famille !']
    ]
  };
  root.KidsJokes = { themes, jokes };
})(typeof window === 'undefined' ? globalThis : window);
