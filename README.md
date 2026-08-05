# Simple Voting Site
A single-page site that provides voting functionality, controlled through Microsoft OAuth & written in Node.js

# Background
This site was made with the assistance of [GPT 5.3 Codex](https://openai.com/index/introducing-gpt-5-3-codex/) with the intent of using it during Student Government business meetings for an easier way of recording every representative's vote in a matter of seconds. Inspired by complaints of the tediousness of roll-call voting and concerns over the independence of voting through a show of hands, the site provides a straightforward way to allow for synchronous roll-call voting, trivially tracked by the site.

The site is login-protected by Microsoft OAuth such that only specific users are able to access the page (for my usecase, filtered by school email domain) and uses [Socket.IO](https://socket.io) for real-time communication. Users fall into one of three categories: chair of the meeting (authority to call for votes), voting representive (able to participate in ongoing votes), or viewers (able to view vote status/history). These designations all occur within the JSON configuration file. With just a few adjustments, this site can easily be adapted by any organization using Microsoft for tracking votes in any situation.

# Set-up & Install
1. [Install Node.js](https://nodejs.org/en/download) on your system (`v20` was used during development).
2. Install the Socket.io package using npm in your project folder: `npm install socket.io`.
3. Download the files or clone this repository into your project folder.
4. Visit [Microsoft Azure](https://azure.microsoft.com), navigate to Entra ID -> App Registrations, then create a new registration. Ensure that the redirect URI is set to `https://localhost:3024` and API Permissions include the User.Read scope for Microsoft Graph.
5. Rename `template-config.json` to `config.json` & add your Microsoft credentials and other instance details.
6. Copy or link your site's SSL certificates to `key.pem` and `cert.pem` within the project folder. If you need to create SSL certificates, check out [LetsEncrypt](https://letsencrypt.com)
