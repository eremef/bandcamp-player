Pod::Spec.new do |s|
  s.name           = 'RemoteNetwork'
  s.version        = '1.0.0'
  s.summary        = 'Native local network observation for Beta Player remote recovery'
  s.description    = s.summary
  s.homepage       = 'https://bandcamp.com'
  s.license        = { :type => 'MIT' }
  s.author         = 'Beta Player'
  s.source         = { :path => '.' }
  s.platform       = :ios, '16.4'
  s.swift_version  = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files   = 'RemoteNetworkModule.swift'
  s.frameworks     = 'Network', 'NetworkExtension', 'CoreLocation'
  s.test_spec 'RemoteNetworkTests' do |test_spec|
    test_spec.source_files = 'Tests/RemoteNetworkTests.swift'
  end
end
