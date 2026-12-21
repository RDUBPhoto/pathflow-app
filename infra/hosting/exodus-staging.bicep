targetScope = 'resourceGroup'

@description('Azure region for the separate Exodus review environment.')
param location string = resourceGroup().location

var siteName = 'exodus4x4-connected-staging'
var storageName = 'exodusstg${uniqueString(resourceGroup().id)}'
var stagingTags = {
  project: 'Exodus 4x4'
  environment: 'Staging'
  purpose: 'Connected owner review'
  lifecycle: 'Temporary'
}

resource site 'Microsoft.Web/staticSites@2024-04-01' = {
  name: siteName
  location: location
  tags: stagingTags
  sku: {
    name: 'Free'
    tier: 'Free'
  }
  properties: {
    stagingEnvironmentPolicy: 'Disabled'
  }
}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageName
  location: location
  kind: 'StorageV2'
  tags: stagingTags
  sku: {
    name: 'Standard_LRS'
  }
  properties: {
    accessTier: 'Hot'
    allowBlobPublicAccess: false
    allowSharedKeyAccess: true
    supportsHttpsTrafficOnly: true
    minimumTlsVersion: 'TLS1_2'
  }
}

output staticWebAppName string = site.name
output stagingHostname string = site.properties.defaultHostname
output storageAccountName string = storage.name
