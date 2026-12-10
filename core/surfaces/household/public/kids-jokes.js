/* Jokes for the Kids Room board, as data. A joke is [question, answer].
   `themes` maps a chore subject to the words that reveal it in a chore title;
   each language then holds jokes per age band and per theme. */
(function (root) {
  'use strict';
  const themes = {
    plants: /plant|arros|water|fleur|flower|jardin|garden|cactus/i,
    dishes: /vaisselle|dish|assiette|plate|table|lave-vaisselle|dishwasher/i,
    room: /chambre|bedroom|room|\blit\b|\bbed\b|rang|tidy|jouet|toy/i,
    pets: /chien|chat|\bdog\b|\bcat\b|animal|nourri|feed|litière|litter|poisson|fish/i,
    homework: /devoir|homework|lecture|\bread|leçon|lesson|école|school|math/i,
    trash: /poubelle|trash|garbage|recycl|compost|ordure/i,
    teeth: /dent|teeth|tooth|bross|brush/i,
    laundry: /linge|laundry|lavage|vêtement|clothes|chaussette|sock|plier|fold/i
  };
  const fr = {
    little: [
      ['Que dit un escargot sur le dos d’une tortue ?', 'Youhou, ça décoiffe !'],
      ['Quel fruit les poissons détestent-ils ?', 'La pêche !'],
      ['Pourquoi les canards sont-ils toujours à l’heure ?', 'Parce qu’ils sont dans l’étang !'],
      ['Comment appelle-t-on un dinosaure qui dort ?', 'Un dino-ronfle !']
    ],
    school: [
      ['Que dit un zéro à un huit ?', 'Belle ceinture !'],
      ['Pourquoi les plongeurs plongent-ils toujours en arrière ?', 'Parce que sinon, ils tombent dans le bateau !'],
      ['Quel est le comble pour un électricien ?', 'Ne pas être au courant !'],
      ['Quel est l’animal le plus heureux ?', 'Le hibou, parce que sa femme est chouette !']
    ],
    teen: [
      ['Pourquoi le livre de maths est-il triste ?', 'Il a trop de problèmes.'],
      ['Que dit un wifi à un autre wifi ?', 'On se capte plus tard !'],
      ['Pourquoi les fantômes sont-ils de mauvais menteurs ?', 'On voit à travers eux.'],
      ['Quel est le comble pour un astronaute ?', 'Être dans la lune.']
    ],
    plants: [
      ['Quel est le comble pour un jardinier ?', 'Raconter des salades !'],
      ['Pourquoi le cactus n’a-t-il pas beaucoup d’amis ?', 'Il est un peu trop piquant !']
    ],
    dishes: [
      ['Pourquoi la vaisselle veut-elle aller à l’école ?', 'Pour devenir encore plus brillante !'],
      ['Que dit une éponge après le souper ?', 'J’absorbe tout ce que tu me dis !']
    ],
    room: [
      ['Quel est le comble pour un oreiller ?', 'Se faire taper dessus alors qu’il n’a rien fait !'],
      ['Que dit la couverture au lit ?', 'Ne t’inquiète pas, je te couvre !']
    ],
    pets: [
      ['Que dit un chien qui trouve un os ?', 'Quelle belle os-casion !'],
      ['Pourquoi le chat adore-t-il l’ordinateur ?', 'À cause de la souris !']
    ],
    homework: [
      ['Pourquoi le crayon est-il allé se coucher ?', 'Il n’avait plus de mine !'],
      ['Pourquoi le livre de maths est-il triste ?', 'Il a trop de problèmes.']
    ],
    trash: [
      ['Que dit une poubelle à une autre poubelle ?', 'Tu as l’air vidée aujourd’hui !']
    ],
    teeth: [
      ['Que dit la brosse à dents au dentifrice ?', 'Presse-toi, on va être en retard !']
    ],
    laundry: [
      ['Pourquoi les chaussettes voyagent-elles toujours à deux ?', 'Parce que seules, elles se perdent dans la sécheuse !']
    ]
  };
  const en = {
    little: [
      ['What do you call a sleeping dinosaur?', 'A dino-snore!'],
      ['Why did the banana go to the doctor?', 'It wasn’t peeling well!'],
      ['What do you call a bear with no teeth?', 'A gummy bear!'],
      ['What does a snail say on a turtle’s back?', 'Wheee, slow down!']
    ],
    school: [
      ['What did zero say to eight?', 'Nice belt!'],
      ['Why was six afraid of seven?', 'Because seven ate nine!'],
      ['Why did the scarecrow win a prize?', 'He was outstanding in his field!'],
      ['What has hands but cannot clap?', 'A clock!']
    ],
    teen: [
      ['Why was the math book sad?', 'It had too many problems.'],
      ['Why don’t scientists trust atoms?', 'They make up everything.'],
      ['Why are ghosts bad liars?', 'You can see right through them.'],
      ['Want to hear a Wi-Fi joke?', 'Never mind, it might not connect.']
    ],
    plants: [
      ['What did the big flower say to the little flower?', 'Hi, bud!'],
      ['Why does the cactus have so few friends?', 'It is a little too prickly!']
    ],
    dishes: [
      ['What did one plate say to the other plate?', 'Dinner is on me!'],
      ['Why does the sponge know everything?', 'It soaks it all up!']
    ],
    room: [
      ['What did the blanket say to the bed?', 'Don’t worry, I’ve got you covered!'],
      ['Why is the pillow so tired?', 'It gets hit every single night!']
    ],
    pets: [
      ['What do you call a dog who does magic?', 'A labracadabrador!'],
      ['Why does the cat love the computer?', 'Because of the mouse!']
    ],
    homework: [
      ['Why did the pencil go to bed?', 'It was feeling dull!'],
      ['Why was the math book sad?', 'It had too many problems.']
    ],
    trash: [
      ['What did one trash can say to the other?', 'You look empty today!']
    ],
    teeth: [
      ['What time should you go to the dentist?', 'Tooth-hurty!']
    ],
    laundry: [
      ['Why do socks always travel in pairs?', 'Alone, they get lost in the dryer!']
    ]
  };
  root.KidsJokes = { themes, fr, en };
})(typeof window === 'undefined' ? globalThis : window);
