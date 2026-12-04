# Proje3D Control

Application de bureau Windows avec interface HTML pour piloter une imprimante 3D joignable sur le réseau local.

## Télécharger pour Windows

L’exécutable portable se trouve dans [`downloads/Proje3D.Control.1.0.0.exe`](downloads/Proje3D.Control.1.0.0.exe). Le ZIP **Code → Download ZIP** inclut ce fichier ; décompresse l’archive puis lance le `.exe`.

## Compatibilité

Il n’existe pas de protocole réseau universel pour toutes les imprimantes 3D. Cette version prend en charge :

- **OctoPrint** par son API HTTP (port habituel `80`, clé API selon la configuration).
- **Klipper/Moonraker** par son API HTTP (port habituel `7125`).
- **G-code TCP brut** si le micrologiciel ou le fabricant expose un port TCP qui accepte des commandes G-code.

Le mode G-code TCP brut ne peut pas téléverser ni sélectionner de fichiers et ne renvoie pas forcément la télémétrie. Les protocoles propriétaires et les imprimantes qui n’exposent pas d’API réseau nécessitent un adaptateur spécifique. L’application n’installe aucun logiciel sur l’imprimante.

Les fonctions disponibles incluent le test de connexion, les déplacements et le homing, l’extrusion/rétraction, la console G-code, le réglage des températures, l’envoi de fichiers et les commandes de démarrage/pause/annulation (selon le protocole).

Les réglages de connexion sont enregistrés localement ; la clé API est volontairement oubliée à la fermeture de l’application.

Sur Windows, la section **Prendre le contrôle** peut afficher une fenêtre déjà ouverte sur le même PC et transmettre les actions de souris (clics et molette) à cette fenêtre. L’aperçu reste local. Cela ne remplace pas un accès distant et ne prend pas en charge la saisie au clavier ; les fenêtres lancées en mode administrateur peuvent refuser les commandes.

## Lancer en développement

Installer Node.js 20 ou plus récent, puis depuis le dossier du projet :

```bash
npm install
npm start
```

## Générer les exécutables Windows

Sur Windows, lancer :

```bash
npm run build:win
```

L’exécutable portable `.exe` est généré dans `dist/`. Il se lance sans installation sur Windows 10/11 x64. Pour générer en plus un installateur, utilisez `npm run build:win:installer` sur Windows.