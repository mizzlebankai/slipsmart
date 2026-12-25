// SlipSmart team & player seed data
// Real teams and hand-picked players (goal scorers) for major leagues.
// Used to populate leagues/teams/players tables so admins can pick
// teams and goal scorers without needing API-Sports team/squad access.

const LEAGUES = [
  {
    id: '39',
    name: 'Premier League',
    country: 'England',
    logo: 'https://media.api-sports.io/football/leagues/39.png',
    api_id: '39',
    teams: [
      {
        id: '42', name: 'Arsenal', shortName: 'ARS', logo: 'https://media.api-sports.io/football/teams/42.png', api_id: '42',
        players: [
          { name: 'Bukayo Saka', position: 'RW', jerseyNumber: '7', api_id: '2710' },
          { name: 'Martin Ødegaard', position: 'CM', jerseyNumber: '8', api_id: '19010' },
          { name: 'Gabriel Martinelli', position: 'LW', jerseyNumber: '11', api_id: '24439' },
          { name: 'Declan Rice', position: 'CM', jerseyNumber: '41', api_id: '16159' },
          { name: 'William Saliba', position: 'CB', jerseyNumber: '2', api_id: '24558' },
          { name: 'Kai Havertz', position: 'ST', jerseyNumber: '29', api_id: '27778' },
          { name: 'Gabriel Jesus', position: 'ST', jerseyNumber: '9', api_id: '27721' },
        ],
      },
      {
        id: '49', name: 'Chelsea', shortName: 'CHE', logo: 'https://media.api-sports.io/football/teams/49.png', api_id: '49',
        players: [
          { name: 'Cole Palmer', position: 'AM', jerseyNumber: '20', api_id: '33794' },
          { name: 'Nicolas Jackson', position: 'ST', jerseyNumber: '15', api_id: '35432' },
          { name: 'Enzo Fernández', position: 'CM', jerseyNumber: '5', api_id: '29593' },
          { name: 'Moises Caicedo', position: 'CM', jerseyNumber: '25', api_id: '31246' },
          { name: 'Reece James', position: 'RB', jerseyNumber: '24', api_id: '27775' },
          { name: 'Christopher Nkunku', position: 'AM', jerseyNumber: '18', api_id: '28605' },
        ],
      },
      {
        id: '40', name: 'Liverpool', shortName: 'LIV', logo: 'https://media.api-sports.io/football/teams/40.png', api_id: '40',
        players: [
          { name: 'Mohamed Salah', position: 'RW', jerseyNumber: '11', api_id: '18148' },
          { name: 'Darwin Núñez', position: 'ST', jerseyNumber: '9', api_id: '28266' },
          { name: 'Cody Gakpo', position: 'LW', jerseyNumber: '18', api_id: '446645' },
          { name: 'Dominik Szoboszlai', position: 'CM', jerseyNumber: '8', api_id: '27271' },
          { name: 'Virgil van Dijk', position: 'CB', jerseyNumber: '4', api_id: '18149' },
          { name: 'Luis Díaz', position: 'LW', jerseyNumber: '23', api_id: '446472' },
        ],
      },
      {
        id: '50', name: 'Manchester City', shortName: 'MCI', logo: 'https://media.api-sports.io/football/teams/50.png', api_id: '50',
        players: [
          { name: 'Erling Haaland', position: 'ST', jerseyNumber: '9', api_id: '164125' },
          { name: 'Phil Foden', position: 'AM', jerseyNumber: '47', api_id: '449187' },
          { name: 'Kevin De Bruyne', position: 'CM', jerseyNumber: '17', api_id: '6369' },
          { name: 'Bernardo Silva', position: 'AM', jerseyNumber: '20', api_id: '8833' },
          { name: 'Rodri', position: 'CM', jerseyNumber: '16', api_id: '28842' },
          { name: 'Jeremy Doku', position: 'LW', jerseyNumber: '11', api_id: '456149' },
        ],
      },
      {
        id: '33', name: 'Manchester United', shortName: 'MUN', logo: 'https://media.api-sports.io/football/teams/33.png', api_id: '33',
        players: [
          { name: 'Marcus Rashford', position: 'LW', jerseyNumber: '10', api_id: '27722' },
          { name: 'Bruno Fernandes', position: 'AM', jerseyNumber: '8', api_id: '24045' },
          { name: 'Alejandro Garnacho', position: 'LW', jerseyNumber: '17', api_id: '456129' },
          { name: 'Rasmus Højlund', position: 'ST', jerseyNumber: '9', api_id: '456218' },
          { name: 'Casemiro', position: 'CM', jerseyNumber: '18', api_id: '5838' },
        ],
      },
      {
        id: '94', name: 'Newcastle United', shortName: 'NEW', logo: 'https://media.api-sports.io/football/teams/34.png', api_id: '34',
        players: [
          { name: 'Alexander Isak', position: 'ST', jerseyNumber: '14', api_id: '27187' },
          { name: 'Anthony Gordon', position: 'LW', jerseyNumber: '10', api_id: '456125' },
          { name: 'Bruno Guimarães', position: 'CM', jerseyNumber: '39', api_id: '27269' },
          { name: 'Kieran Trippier', position: 'RB', jerseyNumber: '23', api_id: '6430' },
        ],
      },
    ],
  },
  {
    id: '140',
    name: 'La Liga',
    country: 'Spain',
    logo: 'https://media.api-sports.io/football/leagues/140.png',
    api_id: '140',
    teams: [
      {
        id: '541', name: 'Real Madrid', shortName: 'RMA', logo: 'https://media.api-sports.io/football/teams/541.png', api_id: '541',
        players: [
          { name: 'Kylian Mbappé', position: 'ST', jerseyNumber: '9', api_id: '18147' },
          { name: 'Vinícius Júnior', position: 'LW', jerseyNumber: '7', api_id: '30111' },
          { name: 'Jude Bellingham', position: 'CM', jerseyNumber: '5', api_id: '33265' },
          { name: 'Federico Valverde', position: 'CM', jerseyNumber: '15', api_id: '27492' },
          { name: 'Antonio Rüdiger', position: 'CB', jerseyNumber: '22', api_id: '2630' },
          { name: 'Rodrygo', position: 'RW', jerseyNumber: '11', api_id: '456109' },
        ],
      },
      {
        id: '529', name: 'Barcelona', shortName: 'BAR', logo: 'https://media.api-sports.io/football/teams/529.png', api_id: '529',
        players: [
          { name: 'Robert Lewandowski', position: 'ST', jerseyNumber: '9', api_id: '910' },
          { name: 'Lamine Yamal', position: 'RW', jerseyNumber: '19', api_id: '596284' },
          { name: 'Raphinha', position: 'RW', jerseyNumber: '11', api_id: '30109' },
          { name: 'Pedri', position: 'CM', jerseyNumber: '8', api_id: '466082' },
          { name: 'Jules Koundé', position: 'CB', jerseyNumber: '23', api_id: '33791' },
          { name: 'Fermín López', position: 'AM', jerseyNumber: '16', api_id: '731384' },
        ],
      },
      {
        id: '530', name: 'Atlético Madrid', shortName: 'ATM', logo: 'https://media.api-sports.io/football/teams/530.png', api_id: '530',
        players: [
          { name: 'Antoine Griezmann', position: 'AM', jerseyNumber: '7', api_id: '1615' },
          { name: 'Álvaro Morata', position: 'ST', jerseyNumber: '19', api_id: '802' },
          { name: 'Marcos Llorente', position: 'CM', jerseyNumber: '14', api_id: '19690' },
          { name: 'José Giménez', position: 'CB', jerseyNumber: '2', api_id: '18805' },
          { name: 'Jan Oblak', position: 'GK', jerseyNumber: '13', api_id: '21606' },
        ],
      },
    ],
  },
  {
    id: '78',
    name: 'Bundesliga',
    country: 'Germany',
    logo: 'https://media.api-sports.io/football/leagues/78.png',
    api_id: '78',
    teams: [
      {
        id: '157', name: 'Bayern Munich', shortName: 'BAY', logo: 'https://media.api-sports.io/football/teams/157.png', api_id: '157',
        players: [
          { name: 'Harry Kane', position: 'ST', jerseyNumber: '9', api_id: '210' },
          { name: 'Jamal Musiala', position: 'AM', jerseyNumber: '42', api_id: '456148' },
          { name: 'Leroy Sané', position: 'RW', jerseyNumber: '10', api_id: '4954' },
          { name: 'Michael Olise', position: 'LW', jerseyNumber: '17', api_id: '456033' },
          { name: 'Joshua Kimmich', position: 'CM', jerseyNumber: '6', api_id: '5709' },
          { name: 'Manuel Neuer', position: 'GK', jerseyNumber: '1', api_id: '1064' },
        ],
      },
      {
        id: '165', name: 'Borussia Dortmund', shortName: 'DOR', logo: 'https://media.api-sports.io/football/teams/165.png', api_id: '165',
        players: [
          { name: 'Serhou Guirassy', position: 'ST', jerseyNumber: '9', api_id: '10651' },
          { name: 'Jamie Bynoe-Gittens', position: 'LW', jerseyNumber: '7', api_id: '718724' },
          { name: 'Julian Brandt', position: 'AM', jerseyNumber: '19', api_id: '5524' },
          { name: 'Marcel Sabitzer', position: 'CM', jerseyNumber: '28', api_id: '15173' },
          { name: 'Gregor Kobel', position: 'GK', jerseyNumber: '1', api_id: '44622' },
        ],
      },
      {
        id: '168', name: 'Bayer Leverkusen', shortName: 'LEV', logo: 'https://media.api-sports.io/football/teams/168.png', api_id: '168',
        players: [
          { name: 'Florian Wirtz', position: 'AM', jerseyNumber: '10', api_id: '731393' },
          { name: 'Victor Boniface', position: 'ST', jerseyNumber: '17', api_id: '378618' },
          { name: 'Granit Xhaka', position: 'CM', jerseyNumber: '8', api_id: '8310' },
          { name: 'Patrik Schick', position: 'ST', jerseyNumber: '14', api_id: '16152' },
          { name: 'Matej Kovař', position: 'GK', jerseyNumber: '1', api_id: '680335' },
        ],
      },
    ],
  },
];

module.exports = { LEAGUES };
