# Lili's Karaoké · page micro

Page web publique qui transforme un téléphone en micro pour **Lili's Karaoké** (appli privée, cadeau de Noël).
Elle ne contient ni chanson ni donnée personnelle.

- `index.html` : page micro ouverte sur le téléphone via le QR code.
- `ecran/` : écran de test (à ouvrir sur l'ordinateur) qui affiche les micros, trace les notes et mesure la latence.
- Le téléphone calcule lui-même la note chantée (algorithme de McLeod, `js/pitch.js`) et envoie seulement la hauteur, environ 33 fois par seconde, par WebRTC (PeerJS).

Bibliothèques incluses (licence MIT) : PeerJS 1.5.4, qrcode-generator 1.4.4.
