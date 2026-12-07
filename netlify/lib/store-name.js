'use strict';
// Deploy previews and branch deploys (hostnames with "--") and local tests get
// their own "-test" stores, so testing never touches live party data.
// Production hostnames never contain "--"; a missing host keeps the live store.
function isTestDeploy(event){
 const host=String(event?.headers?.host||event?.headers?.Host||'').toLowerCase().split(':')[0];
 return host.includes('--')||host==='localhost'||host==='127.0.0.1';
}
const storeName=(base,event)=>isTestDeploy(event)?base+'-test':base;
module.exports={storeName,isTestDeploy};
