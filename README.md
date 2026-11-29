<div align="center">

<img src="res/koyo-logo.svg" width="200" />
<br/>
<h2>
Kōyō
</h2>
Kōyō (紅葉), is a disposal email system just like 10minutemail, but self-hosted on Cloudflare.  
<br />
[<a href="res/screenshot.webp"> Screenshot </a>]
</div>

## Feaures
- Whole project could comfortably run in Cloudflare free tier limits
- Disposible email with several time selection
- Email bouncing that is not active
- Cleanup stale emails regularly
- Passcode protected for unauthorized access

## One-click Deploy
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/huzky-v/koyo)  

After deploying the worker, please find the worker link in the koyo [worker](https://dash.cloudflare.com/?to=/:account/workers-and-pages), it should look like `bar.foo.workers.dev`.  
Go to the link for further setup 

## Permission
You need a [Cloudflare API token](https://dash.cloudflare.com/profile/api-tokens) to finish the setup   
Required Permissions:
- Zone Policy (include the domain in the zone)
  - DNS (Read)
  - Zone (Read)
  - Zone Settings (Read, Edit)
  - Email Routing Rules (Edit)

- Account Policy
  - D1 (Read)
  - Workers Scripts (Edit)

## Limitation
The single email size could not exceed 1MB due to D1 limitation (which is fairly enough for disposible email purpose)

## Disclaimer
This is a hobby project, heavily implemented via Sonnet 5.5, with UI on Gemini 4 Hydrogen.
