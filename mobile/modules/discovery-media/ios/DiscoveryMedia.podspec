Pod::Spec.new do |s|
  s.name           = 'DiscoveryMedia'
  s.version        = '1.0.0'
  s.summary        = 'Native media observation for Beta Player Discovery'
  s.description    = s.summary
  s.homepage       = 'https://bandcamp.com/discover'
  s.license        = { :type => 'MIT' }
  s.author         = 'Beta Player'
  s.source         = { :path => '.' }
  s.platform       = :ios, '16.4'
  s.swift_version  = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files   = '**/*.swift'
  s.frameworks     = 'WebKit'
end
