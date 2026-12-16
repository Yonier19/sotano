export type BuiltinMinigameCategory = 'trivia' | 'pelicula' | 'anime' | 'emoji';

export type BuiltinMinigamesMap = Record<BuiltinMinigameCategory, Record<string, string>>;

export interface BuiltinMinigameItem {
  category: BuiltinMinigameCategory;
  question: string;
  answer: string;
  source: 'builtin';
}

/**
 * Diccionario base oficial integrado directamente en el código fuente de Farmea.
 * Siempre disponible en memoria (prioridad #1) sin depender de MongoDB ni de JSON externos.
 */
export const BUILTIN_MINIGAMES: BuiltinMinigamesMap = {
  trivia: {
    '¿Quién pintó La última cena?': 'Leonardo Da Vinci',
    '¿Cuál es la moneda oficial del Reino Unido?': 'Libra esterlina',
    '¿Cuál es el mamífero más grande del planeta?': 'Ballena',
    '¿Quién compuso la Novena Sinfonía?': 'Ludwig van Beethoven',
    '¿Quién es el autor de La Odisea?': 'Homero',
    '¿Quién descubrió la penicilina?': 'Alexander Fleming',
    '¿Cuál es el planeta más grande del sistema solar?': 'Júpiter',
    '¿Cuál es el elemento químico cuyo símbolo es Au?': 'Oro',
    '¿Cómo se llama el proceso por el que las plantas fabrican su alimento?': 'Fotosíntesis',
    '¿Cuántos corazones tiene un pulpo?': '3',
    '¿Cuál es el país más grande del mundo en superficie?': 'Rusia',
    '¿Cuál es el metal líquido a temperatura ambiente?': 'Mercurio',
    '¿Cuántos huesos tiene el cuerpo humano adulto?': '206',
    '¿Quién pintó el Guernica?': 'Pablo Picasso',
    '¿Qué planeta es conocido como el planeta rojo?': 'Marte',
    '¿Cuántos lados tiene un heptágono?': '7',
    '¿Cuál es el elemento químico con símbolo Fe?': 'Hierro',
    '¿Cuál es el país más poblado del mundo actualmente?': 'India',
    '¿Cuál es el país más pequeño del mundo?': 'Ciudad del Vaticano',
    '¿Qué órgano del cuerpo humano produce la insulina?': 'Páncreas',
    '¿Quién escribió Romeo y Julieta?': 'William Shakespeare',
    '¿Cuál es el océano más grande de la Tierra?': 'Océano Pacífico',
    '¿Quién fue el primer presidente de los Estados Unidos?': 'George Washington',
    '¿Cuál es el mineral más duro conocido en la naturaleza?': 'Diamante',
    '¿Qué instrumento se usa para medir terremotos?': 'Sismógrafo',
    '¿En qué país está la Torre inclinada de Pisa?': 'Italia',
  },
  pelicula: {
    'Un ex-marine parapléjico controla un cuerpo biológico azul en el planeta Pandora.': 'Avatar',
    'Un niño es olvidado accidentalmente por su familia en Navidad y defiende su casa de dos ladrones.':
      'Mi Pobre Angelito',
    'Un arqueólogo aventurero busca reliquias históricas usando un sombrero Fedora y un látigo.':
      'Indiana Jones',
    'Un joven con bajo coeficiente intelectual corre por todo Estados Unidos viviendo grandes momentos históricos.':
      'Forrest Gump',
    'Un hobbit hereda un anillo oscuro y debe viajar hasta un volcán para destruirlo.':
      'El Senor De Los Anillos',
    'Un niño mexicano amante de la música cruza accidentalmente a la Tierra de los Muertos en Día de Muertos.':
      'Coco',
    'Dos monstruos trabajan asustando niños para generar energía hasta que una niña entra a su mundo.':
      'Monsters Inc',
    'Un multimillonario crea un parque temático con dinosaurios clonados que escapan de sus jaulas.':
      'Jurassic Park',
    'El patriarca de una familia mafiosa de Nueva York transfiere el control de su imperio clandestino a su hijo.':
      'El Padrino',
    'Un boxeador humilde de Filadelfia recibe la oportunidad de pelear por el título mundial de peso pesado.':
      'Rocky',
    'Un hacker descubre que el mundo en el que vive es una simulación creada por máquinas.':
      'Matrix',
    'Un ladrón entra en los sueños de las personas para robar o implantar ideas en su subconsciente.':
      'Inception',
    'Un anciano ata miles de globos a su casa para volar hasta las Cataratas del Paraíso en Sudamérica.':
      'Up',
    'Un ciborg asesino es enviado desde el futuro para proteger o eliminar a Sarah Connor.':
      'Terminator',
    'El físico J. Robert Oppenheimer lidera el Proyecto Manhattan para desarrollar la primera bomba atómica.':
      'Oppenheimer',
    'Una familia de superhéroes retirados debe volver a la acción contra un villano con tecnología avanzada.':
      'Los Increíbles',
    'Un auto de carreras arrogante queda atrapado en un pequeño pueblo de la Ruta 66 llamado Radiador Springs.':
      'Cars',
    'Un estudiante obtiene poderes arácnidos tras ser mordido por una araña genéticamente alterada.':
      'Spider-Man',
  },
  anime: {
    'Dos hermanos alquimistas buscan la Piedra Filosofal tras perder partes de sus cuerpos.':
      'Fullmetal Alchemist',
    'Un niño sale de su isla para hacer el examen de Cazador y encontrar a su padre.':
      'Hunter X Hunter',
    'Cazarrecompensas espaciales viajan en la nave Bebop atrapando criminales por todo el sistema solar.':
      'Cowboy Bebop',
    'Un niño huérfano sin magia recibe un grimorio de cinco hojas con un demonio antimagia.':
      'Black Clover',
    "Un joven sin poderes hereda el don 'One For All' para entrar a la academia de héroes U.A.":
      'Boku No Hero Academia',
    'Guerreros buscan siete esferas mágicas que invocan a un dragón capaz de cumplir deseos.':
      'Dragon Ball',
    'La historia de varias generaciones de una familia marcada por una estrella en el hombro y poderes llamados Stands.':
      "JoJo's Bizarre Adventure",
    'Adolescentes pilotan mechas gigantes llamados EVA para defender Tokio-3 de los Ángeles.':
      'Neon Genesis Evangelion',
    'Los alumnos de una clase deben asesinar a su profesor con tentáculos amarillos antes de que destruya la Tierra.':
      'Assassination Classroom',
    'Un guerrero solitario con una espada gigante porta la Marca del Sacrificio en un mundo oscuro.':
      'Berserk',
    'Un cazador de rango E recibe un sistema secreto que le permite subir de nivel él solo.':
      'Solo Leveling',
    'Huérfanos descubren que su adorable orfanato es en realidad una granja para alimentar demonios.':
      'The Promised Neverland',
    'Un universitario sufre un ataque y se convierte en mitad humano y mitad devorador de carne.':
      'Tokyo Ghoul',
    'Una chica que cree en fantasmas y un chico que cree en alienígenas se enfrentan a fenómenos paranormales.':
      'Dandadan',
    'Delincuentes juveniles viajan en el tiempo para salvar a una chica de una peligrosa pandilla.':
      'Tokyo Revengers',
    'Un mago de fuego con bufanda blanca y su gato azul buscan a un dragón llamado Igneel.':
      'Fairy Tail',
  },
  emoji: {
    '🦇 🚗 🃏 🌃': 'Batman',
    '🦖 🏝️ 🧬 🚙': 'Jurassic Park',
    '🏐 🐦‍⬛ 🧡 🤾‍♂️': 'Haikyuu',
    '🎸 💀 🌼 🇲🇽': 'Coco',
    '🧱 🗡️ 🐎 💀': 'Shingeki No Kyojin',
    '📓 🍎 💀 🖊️': 'Death Note',
    '⚡ 👓 🧙‍♂️ 🧹': 'Harry Potter',
    '🐼 🥟 🥋 🐉': 'Kung Fu Panda',
    '🧪 🪨 🚀 🥬': 'Dr. Stone',
    '🐠 🌊 🦈 🦷': 'Buscando a Nemo',
  },
};

export const BUILTIN_MINIGAME_LIST: readonly BuiltinMinigameItem[] = (
  ['pelicula', 'anime', 'trivia', 'emoji'] as const
).flatMap((category) =>
  Object.entries(BUILTIN_MINIGAMES[category]).map(([question, answer]) => ({
    category,
    question,
    answer,
    source: 'builtin' as const,
  })),
);
